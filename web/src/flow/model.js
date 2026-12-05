import {
  eventCoreId,
  eventDestinationId,
  eventOrigin,
  eventTimestamp
} from "../../../src/telemetry/events.mjs";
import {
  activityView,
  destinationEdgeId,
  inputEdgeId,
  reduceFlowActivity,
  redirectEdgeId
} from "./transfers.js";

/*
 * Flow model: what the Flow page draws, as plain data.
 *
 *   buildFlowModel({ topology, events, nodeTotals, now }) -> {
 *     nodes, edges,          // React Flow nodes/edges
 *     items,                 // Map: item id -> { id, data } for the inspector
 *     cores,                 // registered cores (from /api/topology)
 *     structure,             // "topology" | "events": where the nodes came from
 *     consistent,            // false when running cores loaded different configs
 *     nodeIdsFor(event)      // item ids an event belongs to (inspector, filters)
 *   }
 *
 * One graph node per plugin: an input plugin node lists its
 * configured inputs as rows, a destination plugin node its
 * destinations. Each row is an item ("input:<id>",
 * "destination:<id>") with its own wire to the core and its own
 * entry in the inspector. The core is one item too ("core").
 * Destinations that hand observations back to the core get a
 * redirect wire along a lane under the graph.
 *
 * Structure comes from GET /api/topology when the backend has it
 * (rows keyed by configured ids, independent of which core spoke
 * last). Against an older backend it falls back to the latest
 * snapshot plus the ids seen in events. Activity always comes
 * from the event stream, through the transfer reducer in
 * transfers.js: a wire is animated only while an envelope is in
 * flight on it (or for a short pulse where a hop reports no send),
 * a node is lit only while it works. Configured wires stay as quiet
 * connectors; a redirect wire exists only while a handoff is in
 * flight. Counters come from `nodeTotals`
 * (GET /api/stats `nodes`, counted in the database) when given,
 * otherwise from the events at hand. No React here, so it is unit
 * tested.
 */
export { PULSE_MS, TRANSFER_STALE_MS, WORK_STALE_MS } from "./transfers.js";

// Geometry, shared with the node components through node data:
// rows have a fixed height, so handles sit at known offsets.
export const PLUGIN_NODE_WIDTH = 260;
export const CORE_NODE_WIDTH = 220;
export const CORE_NODE_HEIGHT = 120;
export const HEADER_HEIGHT = 36;
export const ROW_HEIGHT = 36;
export const BODY_PADDING = 4;
// Connection points (.flow-port in styles.css) and the node border.
export const PORT_SIZE = 10;
export const NODE_BORDER = 1;
const NODE_GAP = 24;
const LABEL_SPACE = 28;
const INPUT_X = 0;
const CORE_X = PLUGIN_NODE_WIDTH + 146;
const DESTINATION_X = CORE_X + CORE_NODE_WIDTH + 110;
const LANE_MARGIN = 56;
const LANE_STEP = 30;

// CSS variables from styles.css, so wires follow the light/dark theme.
const COLORS = {
  input: "var(--bs-input)",
  destination: "var(--bs-destination)",
  core: "var(--bs-core)",
  dead: "var(--bs-dead)",
  idle: "var(--bs-edge-idle)"
};

export function buildFlowModel({ topology = null, events = [], nodeTotals = null, now = Date.now() } = {}) {
  const structure = collectStructure(topology, events);
  const resolve = createResolver(structure);
  const nodeIdsFor = event => eventNodeIds(event, resolve);

  const stats = new Map();
  const handoffs = new Map();
  const inputCores = new Map();

  for (const event of events) {
    try {
      const timestamp = eventTimestamp(event);

      for (const id of nodeIdsFor(event)) touch(stats, id, event, timestamp);

      collectHistory(event, { resolve, handoffs, inputCores });
    }
    catch {
      // One malformed event must not blank the flow view.
    }
  }

  const cores = topology?.cores ?? [];
  const activity = activityView(reduceFlowActivity(events, { resolve }), { now, cores });

  // Legacy events may name destinations the structure lacks.
  for (const id of handoffs.keys()) {
    if (!structure.destinations.has(id)) {
      structure.destinations.set(id, { id, plugin: null, destination: null });
    }
  }

  const inputs = [...structure.inputs.values()];
  const destinations = [...structure.destinations.values()];
  /*
   * Node status from work only: busy while a lifecycle is open,
   * "stale" when the only open work is too old or sits on a core
   * the registry no longer sees running (status unknown), else idle.
   * Dead and retrying stick until the destination next completes.
   */
  const workStatus = (id, busy) => {
    const node = activity.node(id);
    if (node.working > 0) return busy;
    return node.stale > 0 ? "stale" : "idle";
  };
  const destinationStatus = id => {
    const node = activity.node(id);
    if (node.working > 0) return "running";
    return node.failure ?? (node.stale > 0 ? "stale" : "idle");
  };
  const wire = id => activity.edge(id);
  // Database totals when available, else what the event window shows.
  const count = (id, field) => nodeTotals?.[id]?.[field] ?? stats.get(id)?.[field] ?? 0;
  const lastAt = id => latest(nodeTotals?.[id]?.lastAt ?? null, stats.get(id)?.lastAt ?? null);
  const handoffCount = id => nodeTotals?.[`destination:${id}`]?.handoffs ?? handoffs.get(id)?.count ?? 0;

  const items = new Map();

  for (const input of inputs) {
    const id = `input:${input.id}`;
    const coreId = inputCores.get(input.id);

    items.set(id, item(id, {
      nodeType: "input",
      label: input.id,
      subtitle: [input.plugin ?? input.module, input.input ?? "default"].filter(Boolean).join("."),
      status: workStatus(id, "polling"),
      meta: compactMeta({
        polls: count(id, "polls"),
        outputs: count(id, "observations"),
        last: relativeTime(lastAt(id), now)
      }),
      last: relativeTime(lastAt(id), now),
      footnote: coreId && cores.length > 1 ? `polled by ${coreId}` : null,
      active: activity.node(id).active,
      wireActive: wire(inputEdgeId(input.id)).active,
      wire: wire(inputEdgeId(input.id)),
      inputId: input.id
    }));
  }

  items.set("core", item("core", {
    nodeType: "core",
    label: cores.length > 0 ? "Core pool" : "Brainstem Core",
    subtitle: cores.length > 0 ? coreSummary(cores) : "dedupe · laya · policy · route",
    status: coreStatus(cores, workStatus("core", "deciding")),
    meta: compactMeta({
      decisions: count("core", "decisions"),
      errors: count("core", "errors"),
      last: relativeTime(lastAt("core"), now)
    }),
    decisions: count("core", "decisions"),
    footnote: topology && topology.consistent === false ? "cores loaded different configs" : null,
    active: activity.node("core").active,
    cores
  }));

  for (const destination of destinations) {
    const id = `destination:${destination.id}`;
    const handoffTotal = handoffCount(destination.id);

    items.set(id, item(id, {
      nodeType: "destination",
      label: destination.id,
      subtitle: [destination.plugin, destination.destination].filter(Boolean).join("."),
      status: destinationStatus(id),
      meta: compactMeta({
        delivered: count(id, "delivered"),
        errors: count(id, "errors"),
        ...(handoffTotal ? { handoffs: handoffTotal } : {}),
        last: handoffTotal ? null : relativeTime(lastAt(id), now)
      }),
      last: relativeTime(lastAt(id), now),
      active: activity.node(id).active,
      wireActive: wire(destinationEdgeId(destination.id)).active,
      wire: wire(destinationEdgeId(destination.id)),
      // Past handoffs stay in the inspector (meta, records); the
      // redirect wire exists only while one is in flight.
      redirects: wire(redirectEdgeId(destination.id)).active || wire(redirectEdgeId(destination.id)).stale > 0,
      handingOff: wire(redirectEdgeId(destination.id)).active,
      redirectWire: wire(redirectEdgeId(destination.id)),
      destinationId: destination.id
    }));
  }

  // Plugin nodes, stacked per column.
  const inputGroups = groupByPlugin(inputs, input => input.plugin ?? input.module, "input");
  const destinationGroups = groupByPlugin(destinations, destination => destination.plugin, "destination");
  const columnHeight = groups => groups.reduce((sum, group) => sum + pluginNodeHeight(group.members.length), 0) +
    Math.max(0, groups.length - 1) * NODE_GAP;
  const contentHeight = Math.max(columnHeight(inputGroups), columnHeight(destinationGroups), CORE_NODE_HEIGHT);
  const top = LABEL_SPACE;

  const nodes = [];

  const pluginNodes = (groups, x, kind) => {
    let y = top + (contentHeight - columnHeight(groups)) / 2;

    return groups.map(group => {
      const height = pluginNodeHeight(group.members.length);
      const node = {
        id: group.id,
        type: "pluginNode",
        position: { x, y },
        width: PLUGIN_NODE_WIDTH,
        height,
        draggable: false,
        selectable: false,
        handles: pluginHandles(kind, group.members),
        data: {
          kind,
          plugin: group.plugin,
          label: shortPluginName(group.plugin),
          count: group.members.length,
          active: group.members.some(member => items.get(`${kind}:${member.id}`).data.active),
          rows: group.members.map(member => {
            const row = items.get(`${kind}:${member.id}`);
            return {
              id: row.id,
              handle: safeHandleId(member.id),
              label: row.data.label,
              title: [row.data.subtitle, row.data.footnote].filter(Boolean).join(" · "),
              status: row.data.status,
              last: row.data.last,
              active: row.data.active,
              wireActive: row.data.wireActive,
              redirects: Boolean(row.data.redirects),
              handingOff: Boolean(row.data.handingOff)
            };
          })
        }
      };

      y += height + NODE_GAP;
      return node;
    });
  };

  const inputNodes = pluginNodes(inputGroups, INPUT_X, "input");
  const destinationNodes = pluginNodes(destinationGroups, DESTINATION_X, "destination");
  const coreItem = items.get("core");
  const coreY = top + (contentHeight - CORE_NODE_HEIGHT) / 2;
  const firstY = column => column[0]?.position.y ?? coreY;

  nodes.push(
    columnLabel("inputs", "Inputs", INPUT_X, firstY(inputNodes) - LABEL_SPACE),
    columnLabel("core", "Core", CORE_X, coreY - LABEL_SPACE),
    columnLabel("destinations", "Destinations", DESTINATION_X, firstY(destinationNodes) - LABEL_SPACE)
  );

  nodes.push(
    ...inputNodes,
    {
      id: "core",
      type: "coreNode",
      position: { x: CORE_X, y: coreY },
      width: CORE_NODE_WIDTH,
      height: CORE_NODE_HEIGHT,
      draggable: false,
      handles: coreHandles(),
      data: coreItem.data
    },
    ...destinationNodes
  );

  const groupOf = new Map([
    ...inputGroups.flatMap(group => group.members.map(member => [`input:${member.id}`, group.id])),
    ...destinationGroups.flatMap(group => group.members.map(member => [`destination:${member.id}`, group.id]))
  ]);

  const edges = [
    ...inputs.map(input => {
      const row = items.get(`input:${input.id}`).data;

      return graphEdge({
        id: inputEdgeId(input.id),
        item: `input:${input.id}`,
        kind: "input",
        source: groupOf.get(`input:${input.id}`),
        sourceHandle: `out-${safeHandleId(input.id)}`,
        target: "core",
        targetHandle: "in",
        active: row.wireActive,
        wire: row.wire
      });
    }),
    ...destinations.map(destination => {
      const row = items.get(`destination:${destination.id}`).data;

      return graphEdge({
        id: destinationEdgeId(destination.id),
        item: `destination:${destination.id}`,
        kind: "destination",
        source: "core",
        sourceHandle: "out",
        target: groupOf.get(`destination:${destination.id}`),
        targetHandle: `in-${safeHandleId(destination.id)}`,
        active: row.wireActive,
        wire: row.wire,
        dead: row.status === "dead"
      });
    })
  ];

  /*
   * Redirects: while a destination's handed-back observations are
   * in flight to the core, it is wired to the core's bottom along
   * its own lane under the graph. The wire goes once they arrive.
   */
  const redirecting = destinations.filter(destination => items.get(`destination:${destination.id}`).data.redirects);
  const laneTop = top + contentHeight + LANE_MARGIN;

  redirecting.forEach((destination, index) => {
    const row = items.get(`destination:${destination.id}`).data;

    edges.push({
      id: redirectEdgeId(destination.id),
      source: groupOf.get(`destination:${destination.id}`),
      sourceHandle: `redirect-${safeHandleId(destination.id)}`,
      target: "core",
      targetHandle: "redirect",
      type: "redirect",
      animated: row.handingOff,
      className: [row.handingOff ? "edge-active" : "", row.redirectWire.stale > 0 ? "edge-stale" : ""].filter(Boolean).join(" "),
      data: {
        item: `destination:${destination.id}`,
        kind: "redirect",
        active: row.handingOff,
        pending: row.redirectWire.pending,
        stale: row.redirectWire.stale,
        laneY: laneTop + index * LANE_STEP,
        label: `${destination.id} → ${coreItem.data.label}`,
        first: index === 0
      }
    });
  });

  if (redirecting.length > 0) {
    nodes.unshift({
      id: "redirect-lane",
      type: "laneNode",
      position: { x: INPUT_X - 8, y: laneTop - LANE_STEP },
      width: DESTINATION_X + PLUGIN_NODE_WIDTH + 56 - INPUT_X,
      height: redirecting.length * LANE_STEP + LANE_STEP,
      draggable: false,
      selectable: false,
      focusable: false,
      zIndex: -1,
      data: { label: "Redirect lane" }
    });
  }

  return {
    nodes,
    edges,
    items,
    cores,
    structure: structure.source,
    consistent: topology?.consistent ?? true,
    nodeIdsFor
  };
}

/*
 * Node ids an event belongs to. Handoffs belong to the core and
 * to the destination that emitted them, never to an input.
 */
export function eventNodeIds(event, resolve = createResolver(emptyStructure())) {
  const p = event?.payload ?? {};
  const kind = String(event?.kind ?? "");
  const ids = new Set();
  const inputId = resolve.input(event);
  const destination = resolve.destination(event);

  if (inputId) ids.add(`input:${inputId}`);

  if (kind === "brainstem.output") {
    ids.add("core");
    if (destination) ids.add(`destination:${destination}`);
  }

  if (kind === "brainstem.plugin.log") {
    if (p.scope === "destination" && destination) ids.add(`destination:${destination}`);
  }

  if (kind === "brainstem.core.decision" || kind === "brainstem.core.failed" ||
      kind === "brainstem.core.received" || kind === "brainstem.core.routed") ids.add("core");

  if (kind.startsWith("brainstem.destination.") && destination) {
    ids.add(`destination:${destination}`);
  }

  if (kind === "brainstem.log") {
    if (p.message === "observation decided" || p.observationId) ids.add("core");
    if (destination) ids.add(`destination:${destination}`);
  }

  return [...ids];
}

function collectStructure(topology, events) {
  const structure = emptyStructure();
  const hasTopology = Boolean(
    topology &&
    ((topology.inputs?.length ?? 0) > 0 || (topology.destinations?.length ?? 0) > 0)
  );

  if (hasTopology) {
    structure.source = "topology";
    for (const input of topology.inputs ?? []) structure.inputs.set(input.id, input);
    for (const destination of topology.destinations ?? []) structure.destinations.set(destination.id, destination);
    return structure;
  }

  // Older backend: the latest snapshot, then ids seen in events.
  structure.source = "events";
  const snapshot = [...events].reverse().find(event => event?.kind === "brainstem.snapshot");

  for (const input of snapshot?.payload?.inputs ?? []) structure.inputs.set(input.id, input);
  for (const destination of snapshot?.payload?.destinations ?? []) {
    const id = destination.id ?? `${destination.plugin}:${destination.destination}`;
    structure.destinations.set(id, { ...destination, id });
  }

  const resolve = createResolver(structure);

  for (const event of events) {
    try {
      const p = event?.payload ?? {};
      const inputId = resolve.input(event);

      if (inputId && !structure.inputs.has(inputId)) {
        structure.inputs.set(inputId, {
          id: inputId,
          plugin: p.inputPlugin ?? p.plugin ?? p.input?.plugin ?? null,
          input: p.inputName ?? p.input?.name ?? (typeof p.input === "string" ? p.input : null)
        });
      }

      const destinationId = resolve.destination(event);

      if (destinationId && !structure.destinations.has(destinationId)) {
        const plugin = event.kind === "brainstem.output" ? p.destination?.plugin : p.plugin;
        const name = event.kind === "brainstem.output" ? p.destination?.name : p.destination;
        structure.destinations.set(destinationId, { id: destinationId, plugin: plugin ?? null, destination: name ?? null });
      }
    }
    catch {
      // ignore malformed telemetry
    }
  }

  return structure;
}

/*
 * Maps events to configured ids. Events from runtimes before
 * destination ids were reported only name plugin + destination;
 * those map to the one configured entry with that pair, or to a
 * "plugin:destination" key when the pair is ambiguous or unknown.
 */
function createResolver(structure) {
  const byPluginAndName = new Map();

  for (const destination of structure.destinations.values()) {
    if (!destination.plugin) continue;
    const key = `${destination.plugin}:${destination.destination ?? "default"}`;
    byPluginAndName.set(key, byPluginAndName.has(key) ? null : destination.id);
  }

  return {
    input(event) {
      const origin = eventOrigin(event);
      if (origin?.kind === "destination") return null;

      const p = event?.payload ?? {};
      const kind = String(event?.kind ?? "");

      if (p.scope === "input" && p.id) return p.id;
      if (kind.startsWith("brainstem.input.") && p.id) return p.id;
      if (origin?.kind === "input") return origin.id;
      return null;
    },

    destination(event) {
      const id = eventDestinationId(event);
      if (id) return id;

      const p = event?.payload ?? {};
      const plugin = event?.kind === "brainstem.output" ? p.destination?.plugin : p.plugin;
      const name = event?.kind === "brainstem.output" ? p.destination?.name : p.destination;

      if (!plugin || !name) return null;

      const key = `${plugin}:${name}`;
      return byPluginAndName.get(key) ?? key;
    }
  };
}

/*
 * History only (inspector counters, footnotes); never drives a
 * wire or node indicator.
 */
function collectHistory(event, { resolve, handoffs, inputCores }) {
  const p = event.payload ?? {};
  const kind = event.kind;
  const destinationId = resolve.destination(event);

  if (kind === "brainstem.input.poll.started" && eventCoreId(event)) {
    inputCores.set(p.id, eventCoreId(event));
  }

  if (kind === "brainstem.destination.emitted" && destinationId) {
    const current = handoffs.get(destinationId) ?? { count: 0 };
    current.count += Array.isArray(p.observations) ? p.observations.length : 1;
    handoffs.set(destinationId, current);
  }
}

function coreSummary(cores) {
  const running = cores.filter(core => core.status === "running").length;
  const lost = cores.filter(core => core.status === "lost").length;
  const parts = [`${cores.length} core${cores.length === 1 ? "" : "s"}`, `${running} running`];
  if (lost > 0) parts.push(`${lost} lost`);
  return parts.join(" · ");
}

function coreStatus(cores, activity) {
  if (cores.length === 0) return activity;
  const running = cores.filter(core => core.status === "running").length;
  if (running === 0) return "offline";
  if (cores.some(core => core.status === "lost")) return "degraded";
  return activity;
}

function emptyStructure() {
  return { source: "events", inputs: new Map(), destinations: new Map() };
}

function item(id, data) {
  return { id, data };
}

function columnLabel(id, label, x, y) {
  return {
    id: `label:${id}`,
    type: "columnLabel",
    position: { x, y },
    draggable: false,
    selectable: false,
    focusable: false,
    data: { label }
  };
}

function groupByPlugin(entries, pluginOf, kind) {
  const groups = new Map();

  for (const entry of entries) {
    // Entries without a plugin (legacy events) get a node each.
    const plugin = pluginOf(entry) ?? null;
    const key = plugin ?? `unknown:${entry.id}`;
    if (!groups.has(key)) groups.set(key, { id: `plugin:${kind}:${key}`, plugin, members: [] });
    groups.get(key).members.push(entry);
  }

  return [...groups.values()];
}

/*
 * Connection points, as React Flow node `handles`. With these React
 * Flow places wires from the model instead of from handles it
 * measured in the DOM. App.jsx hands it new node objects on every
 * update (each clock tick and event), and React Flow forgets what
 * it measured whenever a node object is replaced; if a re-measure
 * is lost, every wire stays hidden while nodes and handles still
 * render (#53). The geometry matches the <Handle>s in App.jsx and
 * .flow-port in styles.css: x/y is the port's top-left corner in
 * the node's box, the port is centred on the node's edge (inside
 * its 1px border) and on its row.
 */
export function rowCenter(index) {
  return HEADER_HEIGHT + BODY_PADDING + index * ROW_HEIGHT + ROW_HEIGHT / 2;
}

function port(id, type, position, centerX, centerY) {
  return { id, type, position, x: centerX - PORT_SIZE / 2, y: centerY - PORT_SIZE / 2, width: PORT_SIZE, height: PORT_SIZE };
}

function pluginHandles(kind, members) {
  const left = NODE_BORDER;
  const right = PLUGIN_NODE_WIDTH - NODE_BORDER;

  return members.flatMap((member, index) => {
    const handle = safeHandleId(member.id);
    const y = NODE_BORDER + rowCenter(index);

    if (kind === "input") return [port(`out-${handle}`, "source", "right", right, y)];
    // The redirect port is always there (hidden while idle), so the
    // handle set never changes on a live update: React Flow applies
    // new nodes before new edges, and a port that disappears with
    // its wire would briefly leave that wire without a handle.
    return [
      port(`in-${handle}`, "target", "left", left, y),
      port(`redirect-${handle}`, "source", "right", right, y)
    ];
  });
}

function coreHandles() {
  const middleY = CORE_NODE_HEIGHT / 2;

  return [
    port("in", "target", "left", NODE_BORDER, middleY),
    port("out", "source", "right", CORE_NODE_WIDTH - NODE_BORDER, middleY),
    port("redirect", "target", "bottom", CORE_NODE_WIDTH / 2, CORE_NODE_HEIGHT - NODE_BORDER)
  ];
}

export function pluginNodeHeight(rows) {
  return HEADER_HEIGHT + BODY_PADDING * 2 + Math.max(rows, 1) * ROW_HEIGHT + 2;
}

// "@brainstem/http-health" -> "http-health"; others stay whole.
function shortPluginName(plugin) {
  if (!plugin) return "unknown plugin";
  return plugin.replace(/^@brainstem\//, "");
}

function graphEdge({ id, item, kind, source, sourceHandle, target, targetHandle, active, wire, dead = false }) {
  const color = dead ? COLORS.dead : active ? COLORS[kind] : COLORS.idle;
  const stale = !active && wire.stale > 0;

  return {
    id,
    source,
    sourceHandle,
    target,
    targetHandle,
    animated: active,
    type: "default",
    className: [active ? "edge-active" : "", stale ? "edge-stale" : "", dead ? "edge-dead" : ""].filter(Boolean).join(" "),
    style: {
      stroke: color,
      strokeWidth: active ? 2 : 1.5,
      ...(dead ? { strokeDasharray: "5 5" } : {})
    },
    // pending: envelopes in flight; stale: sent long ago, never received.
    data: { item, kind, active, pending: wire.pending, stale: wire.stale, dead, color: dead ? COLORS.dead : COLORS[kind] }
  };
}

function latest(a, b) {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

function safeHandleId(value) {
  return String(value).replace(/[^a-zA-Z0-9_-]/g, "_");
}

/*
 * Window counters, the same fields as the database totals
 * (nodeStatsForEvent in src/telemetry/events.mjs).
 */
function touch(stats, nodeId, event, timestamp) {
  const current = stats.get(nodeId) ?? { polls: 0, observations: 0, decisions: 0, delivered: 0, errors: 0, lastAt: null };
  const payload = event.payload ?? {};

  if (event.kind === "brainstem.log") {
    if (payload.message === "input poll started") current.polls += 1;
    if (payload.message === "observation decided") current.decisions += 1;
    if (payload.level === "error") current.errors += 1;
  }
  if (event.kind === "brainstem.input.poll.started") current.polls += 1;
  if (event.kind === "brainstem.input.observation") current.observations += 1;
  if (event.kind === "brainstem.core.decision") current.decisions += 1;
  if (event.kind === "brainstem.destination.completed") current.delivered += 1;
  if (event.kind === "brainstem.plugin.log" && payload.level === "error") current.errors += 1;
  if (String(event.kind ?? "").includes("failed")) current.errors += 1;
  current.lastAt = timestamp;
  stats.set(nodeId, current);
}

function compactMeta(items) {
  return Object.entries(items)
    .filter(([, value]) => value !== null && value !== undefined && value !== "never")
    .map(([label, value]) => ({ label, value }));
}

function relativeTime(timestamp, now) {
  if (!timestamp) return "never";
  const delta = now - Date.parse(timestamp);
  if (delta < 5_000) return "now";
  if (delta < 60_000) return `${Math.round(delta / 1000)}s`;
  if (delta < 60 * 60_000) return `${Math.round(delta / 60_000)}m`;
  return `${Math.round(delta / 3_600_000)}h`;
}
