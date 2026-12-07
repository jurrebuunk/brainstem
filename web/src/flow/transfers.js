import { eventCoreId, eventOrigin, eventTimestamp } from "../../../src/telemetry/events.mjs";

/*
 * Flow activity: transfers on wires and work on nodes, kept apart.
 *
 *   reduceFlowActivity(events, { resolve }) -> state
 *   activityView(state, { now, cores }) -> {
 *     edges: Map edgeId -> { pending, stale, pulse, active },
 *     nodes: Map nodeId -> { working, stale, pulse, active, failure }
 *   }
 *
 * A transfer is one envelope on one hop, one attempt:
 *
 *   hop                 starts at (sent)                  settles at (received / terminal)
 *   input -> core       input.poll.completed (emissions)  core.received, core.failed
 *   core -> dest        core.routed (deliveries)          destination.running/.skipped/.failed
 *   dest -> core        destination.emitted (emissions)   core.received, core.failed
 *
 * A failed attempt that will be retried settles and starts the next
 * attempt, so a retry is a new transfer. Never settled by job
 * completion: a destination can run for an hour after it received
 * its delivery, and its wire is quiet for that hour. A settled
 * transfer keeps its wire moving for WIRE_LINGER_MS, so hops that
 * land within milliseconds are still seen.
 *
 * Work is what a node is doing, from worker lifecycle events only:
 *   input  polling   input.poll.started   -> .completed / .failed / .cancelled
 *          (one work item per attempt, keyed by pollId; a retry is a
 *          new attempt with a new pollId and the failed one is closed)
 *   core   deciding  core.received        -> core.decision / core.failed
 *   dest   running   destination.running  -> .completed / .failed
 *
 * The same reducer folds the replayed history (GET /api/events) and
 * live events, so a refresh draws what was live. Every transfer and
 * work item has an envelope key and an attempt; a per-envelope
 * watermark records the highest settled attempt, so duplicates,
 * receipts that arrive before their send, and late starts after a
 * reconnect never resurrect a settled transfer, and a settle for one
 * envelope never touches its neighbour on the same wire.
 *
 * Hops where the runtime reports no send (runtimes before this
 * telemetry) show a short one-shot pulse at the receipt instead of
 * pretending something is pending. Pulses expire by event timestamp,
 * so replaying old history shows none.
 */

// A one-shot pulse (instantaneous hop or lifecycle tick) shows this long.
export const PULSE_MS = 2_500;
// A wire keeps moving this long after its transfer lands, so a hop
// that settles within milliseconds is still visible.
export const WIRE_LINGER_MS = 1_500;
// A transfer pending this long without a receipt is drawn as stale,
// not as moving: its receipt was probably lost (telemetry is
// best-effort) or the queue is stuck.
export const TRANSFER_STALE_MS = 10 * 60_000;
// Open work this old without a finish is shown as stale.
export const WORK_STALE_MS = 60 * 60_000;

export function inputEdgeId(id) {
  return `edge-input-${id}`;
}

export function destinationEdgeId(id) {
  return `edge-destination-${id}`;
}

export function redirectEdgeId(id) {
  return `edge-redirect-${id}`;
}

export function emptyFlowActivity() {
  return {
    transfers: new Map(),   // "envelope" -> Map attempt -> { edge, at }
    transferMarks: new Map(), // "envelope" -> highest settled attempt
    work: new Map(),        // "envelope" -> Map attempt -> { node, at, coreId }
    workMarks: new Map(),
    edgePulses: new Map(),  // edgeId -> latest pulse timestamp
    edgeLanded: new Map(),  // edgeId -> latest settle of a known transfer
    nodePulses: new Map(),  // nodeId -> latest pulse timestamp
    failures: new Map()     // destination node id -> "dead" | "retrying"
  };
}

export function reduceFlowActivity(events, { resolve, state = emptyFlowActivity() } = {}) {
  for (const event of events) {
    try {
      applyEvent(state, event, resolve);
    }
    catch {
      // One malformed event must not blank the flow view.
    }
  }
  return state;
}

function applyEvent(state, event, resolve) {
  const p = event?.payload ?? {};
  const kind = String(event?.kind ?? "");
  const at = eventTimestamp(event);
  const origin = eventOrigin(event);
  const coreId = eventCoreId(event);
  const attempt = Number.isInteger(p.attempt) && p.attempt > 0 ? p.attempt : 1;

  // Edge of a decide hop, from where the envelope came from.
  const decideEdge = () => {
    if (origin?.kind === "destination" && origin.id) return redirectEdgeId(origin.id);
    if (origin?.kind === "input" && origin.id) return inputEdgeId(origin.id);
    const inputId = resolve.input(event);
    return inputId ? inputEdgeId(inputId) : null;
  };

  switch (kind) {
    // ---- input node -------------------------------------------------
    case "brainstem.input.poll.started":
      // One core polls an input one attempt at a time: a new start
      // ends whatever earlier attempt is still open there (its
      // terminal event was lost or predates per-attempt telemetry).
      closePolls(state, `input:${p.id}`, coreId, at);
      if (p.pollId) openWork(state, `poll:${p.pollId}`, 1, `input:${p.id}`, at, coreId);
      else pulse(state.nodePulses, `input:${p.id}`, at);
      return;

    case "brainstem.input.poll.cancelled":
      if (p.pollId) closeWork(state, `poll:${p.pollId}`, 1);
      return;

    case "brainstem.input.poll.completed":
    case "brainstem.input.poll.failed":
      if (p.pollId) closeWork(state, `poll:${p.pollId}`, 1);
      // Runtimes before per-attempt poll telemetry sent .failed
      // without a pollId, once, after the last retry.
      else if (kind.endsWith("failed")) closePolls(state, `input:${p.id}`, coreId, at);
      pulse(state.nodePulses, `input:${p.id}`, at);
      // Sent: the poll's envelopes are queued for a core.
      for (const emission of kind.endsWith("completed") ? emissionsOf(p) : []) {
        startTransfer(state, `decide:${emission.emissionId}`, 1, inputEdgeId(p.id), at);
      }
      return;

    // ---- decide hop and core node -----------------------------------
    case "brainstem.core.received":
      if (p.emissionId) {
        receiveTransfer(state, `decide:${p.emissionId}`, attempt, decideEdge(), at);
        openWork(state, `decide:${p.emissionId}`, attempt, "core", at, coreId);
      }
      else {
        pulse(state.edgePulses, decideEdge(), at);
        pulse(state.nodePulses, "core", at);
      }
      return;

    case "brainstem.core.decision":
      pulse(state.nodePulses, "core", at);
      if (p.emissionId) {
        // Received is implied; covers a lost receipt event.
        settleTransfer(state, `decide:${p.emissionId}`, attempt, at);
        closeWork(state, `decide:${p.emissionId}`, attempt);
      }
      else {
        // Older runtime: the decision is all we know of the hop.
        pulse(state.edgePulses, decideEdge(), at);
      }
      return;

    case "brainstem.core.failed":
      pulse(state.nodePulses, "core", at);
      if (p.emissionId) {
        settleTransfer(state, `decide:${p.emissionId}`, attempt, at);
        closeWork(state, `decide:${p.emissionId}`, attempt);
        // Back on the queue: the retry is a new transfer.
        if (!p.dead) startTransfer(state, `decide:${p.emissionId}`, attempt + 1, decideEdge(), at);
      }
      return;

    case "brainstem.core.routed":
      for (const delivery of Array.isArray(p.deliveries) ? p.deliveries : []) {
        if (!delivery?.deliveryKey || !delivery.destinationId) continue;
        startTransfer(state, `deliver:${delivery.deliveryKey}`, 1, destinationEdgeId(delivery.destinationId), at);
      }
      return;

    default:
      break;
  }

  // ---- deliver hop and destination node -----------------------------
  if (kind === "brainstem.output") {
    // Pre-2.x output envelope: an instant at the destination.
    const destinationId = resolve.destination(event);
    if (destinationId) {
      pulse(state.edgePulses, destinationEdgeId(destinationId), at);
      pulse(state.nodePulses, `destination:${destinationId}`, at);
    }
    return;
  }

  if (!kind.startsWith("brainstem.destination.") || kind === "brainstem.destination.loaded") return;

  const destinationId = resolve.destination(event);
  if (!destinationId) return;

  const node = `destination:${destinationId}`;
  const edge = destinationEdgeId(destinationId);
  const envelope = p.deliveryKey ? `deliver:${p.deliveryKey}` : null;

  if (kind === "brainstem.destination.running") {
    pulse(state.nodePulses, node, at);
    if (envelope) {
      receiveTransfer(state, envelope, attempt, edge, at);
      openWork(state, envelope, attempt, node, at, coreId);
    }
    else {
      pulse(state.edgePulses, edge, at);
    }
    return;
  }

  if (kind === "brainstem.destination.skipped") {
    // Already delivered: received and done at once.
    if (envelope) receiveTransfer(state, envelope, attempt, edge, at);
    return;
  }

  if (kind === "brainstem.destination.completed") {
    pulse(state.nodePulses, node, at);
    if (envelope) {
      settleTransfer(state, envelope, attempt, at);
      closeWork(state, envelope, attempt);
    }
    state.failures.delete(node);
    return;
  }

  if (kind === "brainstem.destination.failed") {
    pulse(state.nodePulses, node, at);
    state.failures.set(node, p.dead ? "dead" : "retrying");
    if (envelope) {
      settleTransfer(state, envelope, attempt, at);
      closeWork(state, envelope, attempt);
      if (!p.dead) startTransfer(state, envelope, attempt + 1, edge, at);
    }
    return;
  }

  if (kind === "brainstem.destination.emitted") {
    pulse(state.nodePulses, node, at);
    const emissions = emissionsOf(p);
    if (emissions.length > 0) {
      for (const emission of emissions) {
        startTransfer(state, `decide:${emission.emissionId}`, 1, redirectEdgeId(destinationId), at);
      }
    }
    else {
      // Older runtime: no emission ids, so no receipt to wait for.
      pulse(state.edgePulses, redirectEdgeId(destinationId), at);
    }
  }
}

function emissionsOf(payload) {
  return (Array.isArray(payload.emissions) ? payload.emissions : [])
    .filter(emission => emission && emission.emissionId);
}

// ---- transfers -------------------------------------------------------

function startTransfer(state, envelope, attempt, edge, at) {
  if (!edge) return;
  if ((state.transferMarks.get(envelope) ?? 0) >= attempt) return; // already settled (late or duplicate)

  const attempts = state.transfers.get(envelope) ?? new Map();
  if (!attempts.has(attempt)) attempts.set(attempt, { edge, at });
  state.transfers.set(envelope, attempts);
}

/*
 * A receipt. When no send was seen for it (an older runtime, or the
 * send fell out of the event window) the hop shows a one-shot pulse.
 */
function receiveTransfer(state, envelope, attempt, edge, at) {
  const known = state.transfers.get(envelope)?.has(attempt);
  const settled = (state.transferMarks.get(envelope) ?? 0) >= attempt;

  if (!known && !settled) pulse(state.edgePulses, edge, at);
  settleTransfer(state, envelope, attempt, at);
}

// Settles this attempt and any earlier one of the same envelope.
// A settled transfer leaves its wire moving for WIRE_LINGER_MS.
function settleTransfer(state, envelope, attempt, at) {
  state.transferMarks.set(envelope, Math.max(state.transferMarks.get(envelope) ?? 0, attempt));

  const attempts = state.transfers.get(envelope);
  if (!attempts) return;

  for (const [key, transfer] of [...attempts]) {
    if (key > attempt) continue;
    pulse(state.edgeLanded, transfer.edge, at);
    attempts.delete(key);
  }
  if (attempts.size === 0) state.transfers.delete(envelope);
}

// ---- work --------------------------------------------------------------

function openWork(state, envelope, attempt, node, at, coreId) {
  if ((state.workMarks.get(envelope) ?? 0) >= attempt) return;

  const attempts = state.work.get(envelope) ?? new Map();
  // A newer attempt replaces an older one (a lease ran out and
  // another core picked the job up without a failure event).
  for (const key of [...attempts.keys()]) {
    if (key < attempt) attempts.delete(key);
  }
  if (!attempts.has(attempt)) attempts.set(attempt, { node, at, coreId });
  state.work.set(envelope, attempts);
}

function closeWork(state, envelope, attempt) {
  state.workMarks.set(envelope, Math.max(state.workMarks.get(envelope) ?? 0, attempt));

  const attempts = state.work.get(envelope);
  if (!attempts) return;

  for (const key of [...attempts.keys()]) {
    if (key <= attempt) attempts.delete(key);
  }
  if (attempts.size === 0) state.work.delete(envelope);
}

// Closes the open poll attempts on an input node from one core.
function closePolls(state, node, coreId, at) {
  for (const [envelope, attempts] of [...state.work]) {
    if (!envelope.startsWith("poll:")) continue;
    for (const [attempt, work] of attempts) {
      if (work.node !== node) continue;
      if (coreId && work.coreId && work.coreId !== coreId) continue;
      if (Date.parse(work.at) > Date.parse(at)) continue;
      closeWork(state, envelope, attempt);
    }
  }
}

function pulse(pulses, id, at) {
  if (!id || !at) return;
  const current = pulses.get(id);
  if (!current || Date.parse(at) > Date.parse(current)) pulses.set(id, at);
}

// ---- view --------------------------------------------------------------

export function activityView(state, { now = Date.now(), cores = [] } = {}) {
  const edges = new Map();
  const nodes = new Map();
  const age = at => now - Date.parse(at);
  const pulsing = at => Boolean(at) && age(at) < PULSE_MS;
  // Work on a core the registry no longer sees running is unknown.
  const coreGone = new Set(cores.filter(core => core.status && core.status !== "running").map(core => core.id));

  const edge = id => {
    if (!edges.has(id)) edges.set(id, { pending: 0, stale: 0, pulse: false, active: false });
    return edges.get(id);
  };
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, { working: 0, stale: 0, pulse: false, active: false, failure: null });
    return nodes.get(id);
  };

  for (const attempts of state.transfers.values()) {
    for (const transfer of attempts.values()) {
      const entry = edge(transfer.edge);
      if (age(transfer.at) >= TRANSFER_STALE_MS) entry.stale += 1;
      else entry.pending += 1;
    }
  }

  for (const [id, at] of state.edgePulses) {
    if (pulsing(at)) edge(id).pulse = true;
  }

  for (const [id, at] of state.edgeLanded) {
    if (Boolean(at) && age(at) < WIRE_LINGER_MS) edge(id).pulse = true;
  }

  for (const attempts of state.work.values()) {
    for (const work of attempts.values()) {
      const entry = node(work.node);
      if (age(work.at) >= WORK_STALE_MS || coreGone.has(work.coreId)) entry.stale += 1;
      else entry.working += 1;
    }
  }

  for (const [id, at] of state.nodePulses) {
    if (pulsing(at)) node(id).pulse = true;
  }

  for (const [id, failure] of state.failures) node(id).failure = failure;

  for (const entry of edges.values()) entry.active = entry.pending > 0 || entry.pulse;
  for (const entry of nodes.values()) entry.active = entry.working > 0 || entry.pulse;

  return {
    edges,
    nodes,
    edge: id => edges.get(id) ?? { pending: 0, stale: 0, pulse: false, active: false },
    node: id => nodes.get(id) ?? { working: 0, stale: 0, pulse: false, active: false, failure: null }
  };
}
