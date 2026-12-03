import {
  eventCoreId,
  eventDestinationId,
  eventOrigin,
  eventTimestamp
} from "../../../src/telemetry/events.mjs";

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
 * from the event stream. Counters come from `nodeTotals`
 * (GET /api/stats `nodes`, counted in the database) when given,
 * otherwise from the events at hand. No React here, so it is unit
 * tested.
 */
const ACTIVE_FOR_MS = 30_000;
// A handoff animates its redirect wire this long.
export const HANDOFF_VISIBLE_MS = 8_000;

// Geometry, shared with the node components through node data:
// rows have a fixed height, so handles sit at known offsets.
export const PLUGIN_NODE_WIDTH = 260;
export const CORE_NODE_WIDTH = 220;
export const CORE_NODE_HEIGHT = 120;
export const HEADER_HEIGHT = 36;
export const ROW_HEIGHT = 36;
export const BODY_PADDING = 4;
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

  const nodeActivity = new Map();
  const edgeActivity = new Map();
  const nodeStatus = new Map();
  const stats = new Map();
  const handoffs = new Map();
  const inputCores = new Map();

  for (const event of events) {
    try {
      const timestamp = eventTimestamp(event);
      const activityAt = activityTimestamp(event);

      for (const id of nodeIdsFor(event)) {
        touch(stats, id, event, timestamp);
        nodeActivity.set(id, activityAt);
      }

      collectActivity(event, activityAt, { resolve, edgeActivity, nodeStatus, handoffs, inputCores });
    }
    catch {
      // One malformed event must not blank the flow view.
    }
  }

  // Legacy events may name destinations the structure lacks.
  for (const id of handoffs.keys()) {
    if (!structure.destinations.has(id)) {
      structure.destinations.set(id, { id, plugin: null, destination: null });
    }
  }

  const inputs = [...structure.inputs.values()];
  const destinations = [...structure.destinations.values()];
  const cores = topology?.cores ?? [];
  const isActive = timestamp => Boolean(timestamp) && now - Date.parse(timestamp) < ACTIVE_FOR_MS;
  const activeStatus = (id, fallback) => isActive(nodeActivity.get(id)) ? nodeStatus.get(id) ?? fallback : fallback;
  // Dead and retrying stick until the next successful activity.
  const destinationStatus = id => {
    const status = nodeStatus.get(id);
    return status === "dead" || status === "retrying" ? status : activeStatus(id, "idle");
  };
  // Database totals when available, else what the event window shows.
  const count = (id, field) => nodeTotals?.[id]?.[field] ?? stats.get(id)?.[field] ?? 0;
  const lastAt = id => latest(nodeTotals?.[id]?.lastAt ?? null, stats.get(id)?.lastAt ?? null);
  const handoffCount = id => nodeTotals?.[`destination:${id}`]?.handoffs ?? handoffs.get(id)?.count ?? 0;
  const handingOff = id => {
    const at = handoffs.get(id)?.lastAt;
    return Boolean(at) && now - Date.parse(at) < HANDOFF_VISIBLE_MS;
  };

  const items = new Map();

  for (const input of inputs) {
    const id = `input:${input.id}`;
    const coreId = inputCores.get(input.id);

    items.set(id, item(id, {
      nodeType: "input",
      label: input.id,
      subtitle: [input.plugin ?? input.module, input.input ?? "default"].filter(Boolean).join("."),
      status: activeStatus(id, "idle"),
      meta: compactMeta({
        polls: count(id, "polls"),
        outputs: count(id, "observations"),
        last: relativeTime(lastAt(id), now)
      }),
      last: relativeTime(lastAt(id), now),
      footnote: coreId && cores.length > 1 ? `polled by ${coreId}` : null,
      active: isActive(nodeActivity.get(id)),
      wireActive: isActive(edgeActivity.get(inputEdgeId(input.id))),
      inputId: input.id
    }));
  }

  items.set("core", item("core", {
    nodeType: "core",
    label: cores.length > 0 ? "Core pool" : "Brainstem Core",
    subtitle: cores.length > 0 ? coreSummary(cores) : "dedupe · laya · policy · route",
    status: coreStatus(cores, activeStatus("core", "idle")),
    meta: compactMeta({
      decisions: count("core", "decisions"),
      errors: count("core", "errors"),
      last: relativeTime(lastAt("core"), now)
    }),
    decisions: count("core", "decisions"),
    footnote: topology && topology.consistent === false ? "cores loaded different configs" : null,
    active: isActive(nodeActivity.get("core")),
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
      active: isActive(nodeActivity.get(id)),
      wireActive: isActive(edgeActivity.get(destinationEdgeId(destination.id))),
      redirects: handoffTotal > 0 || handoffs.has(destination.id),
      handingOff: handingOff(destination.id),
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
        active: row.wireActive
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
        dead: row.status === "dead"
      });
    })
  ];

  /*
   * Redirects: a destination that handed observations back to the
   * core is wired to the core's bottom along its own lane under the
   * graph. The wire animates while a handoff is happening.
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
      className: row.handingOff ? "edge-active" : "",
      data: {
        item: `destination:${destination.id}`,
        kind: "redirect",
        active: row.handingOff,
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

  if (kind === "brainstem.core.decision" || kind === "brainstem.core.failed") ids.add("core");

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

function collectActivity(event, timestamp, { resolve, edgeActivity, nodeStatus, handoffs, inputCores }) {
  const p = event.payload ?? {};
  const kind = event.kind;
  const origin = eventOrigin(event);
  const inputId = resolve.input(event);
  const destinationId = resolve.destination(event);

  if (kind === "brainstem.input.poll.started") {
    nodeStatus.set(`input:${p.id}`, "polling");
    if (eventCoreId(event)) inputCores.set(p.id, eventCoreId(event));
  }

  if (kind === "brainstem.input.observation" && inputId) {
    edgeActivity.set(inputEdgeId(inputId), timestamp);
  }

  if (kind === "brainstem.core.decision") {
    nodeStatus.set("core", "deciding");
    if (inputId) edgeActivity.set(inputEdgeId(inputId), timestamp);

    // A decision on a handed-off observation (also how older
    // runtimes, without the emitted event, show a handoff).
    if (origin?.kind === "destination" && origin.id) {
      const current = handoffs.get(origin.id) ?? { count: 0, lastAt: null };
      current.lastAt = latest(current.lastAt, timestamp);
      handoffs.set(origin.id, current);
    }
  }

  if (kind === "brainstem.destination.emitted" && destinationId) {
    const current = handoffs.get(destinationId) ?? { count: 0, lastAt: null };
    current.count += Array.isArray(p.observations) ? p.observations.length : 1;
    current.lastAt = latest(current.lastAt, timestamp);
    handoffs.set(destinationId, current);
  }

  if (kind === "brainstem.destination.running" && destinationId) {
    nodeStatus.set(`destination:${destinationId}`, "running");
    edgeActivity.set(destinationEdgeId(destinationId), timestamp);
  }

  if (kind === "brainstem.destination.failed" && destinationId) {
    nodeStatus.set(`destination:${destinationId}`, p.dead ? "dead" : "retrying");
  }

  if (kind === "brainstem.output") {
    if (inputId) edgeActivity.set(inputEdgeId(inputId), timestamp);
    if (destinationId) {
      edgeActivity.set(destinationEdgeId(destinationId), timestamp);
      nodeStatus.set(`destination:${destinationId}`, "running");
    }
    nodeStatus.set("core", "deciding");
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

export function pluginNodeHeight(rows) {
  return HEADER_HEIGHT + BODY_PADDING * 2 + Math.max(rows, 1) * ROW_HEIGHT + 2;
}

// "@brainstem/http-health" -> "http-health"; others stay whole.
function shortPluginName(plugin) {
  if (!plugin) return "unknown plugin";
  return plugin.replace(/^@brainstem\//, "");
}

function graphEdge({ id, item, kind, source, sourceHandle, target, targetHandle, active, dead = false }) {
  const color = dead ? COLORS.dead : active ? COLORS[kind] : COLORS.idle;

  return {
    id,
    source,
    sourceHandle,
    target,
    targetHandle,
    animated: active,
    type: "default",
    className: [active ? "edge-active" : "", dead ? "edge-dead" : ""].filter(Boolean).join(" "),
    style: {
      stroke: color,
      strokeWidth: active ? 2 : 1.5,
      ...(dead ? { strokeDasharray: "5 5" } : {})
    },
    data: { item, kind, active, dead, color: dead ? COLORS.dead : COLORS[kind] }
  };
}

function latest(a, b) {
  if (!a) return b;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

function inputEdgeId(id) {
  return `edge-input-${id}`;
}

function destinationEdgeId(id) {
  return `edge-destination-${id}`;
}

function redirectEdgeId(id) {
  return `edge-redirect-${id}`;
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

function activityTimestamp(event) {
  // Receive time for live highlights: payload timestamps can describe
  // the observed object and be much older than ingestion.
  return event.receivedAt ?? event.payload?.timestamp ?? new Date().toISOString();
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
