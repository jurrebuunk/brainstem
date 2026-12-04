import { createHash, randomUUID } from "node:crypto";

import { hermesRequest } from "./client.mjs";
import { claimSession, memoryKeyFor, recordSession, releaseSession } from "./session.mjs";

const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"]);

/*
 * One agent run for one delivery, watched until it ends.
 *
 * Plugin state `run:<delivery>` records the run as soon as Hermes
 * accepts it: { generation, runId, scope, startedAt, status }. A
 * retried delivery (lease lost, core restart) finds it and resumes
 * watching instead of starting again. Each generation has its own
 * Idempotency-Key, so a failed run can be retried with a new one,
 * while a lost POST response replays the same run.
 *
 * Resolves to { runId, sessionId, output, status }.
 */
export async function runAgent(ctx, hermes, {
  input,
  scope = null,             // null: no session (a one-off run)
  timeoutMs = hermes.dispatch.timeoutMs,
  now = Date.now,
  sleep = abortableSleep
}) {
  const signal =
    ctx.signal;

  const key =
    deliveryKey(ctx);

  const runKey =
    `run:${key}`;

  let record =
    await ctx.state.get(runKey) ?? { generation: 0, runId: null };

  if (!record.runId) {
    record =
      await startRun(ctx, hermes, { input, scope, key, record, runKey, now, sleep });
  }

  const status =
    await watchRun(ctx, hermes, record, { timeoutMs, now, sleep, signal });

  if (status.status === "completed") {
    await finish(ctx, runKey, record, scope, key, { completed: true, sessionId: status.session_id });

    return {
      runId: record.runId,
      sessionId: status.session_id ?? null,
      output: typeof status.output === "string" ? status.output : String(status.output ?? ""),
      status: status.status
    };
  }

  // failed, cancelled, interrupted: the next attempt starts a new run.
  await ctx.state.set(runKey, {
    generation: record.generation + 1,
    runId: null
  });
  await releaseSession(ctx, scope ?? "", key);

  const error = new Error(
    `Hermes run ${record.runId} ${status.status}${status.error ? `: ${status.error}` : ""}`
  );
  error.runStatus = status.status;
  throw error;
}

async function startRun(ctx, hermes, { input, scope, key, record, runKey, now, sleep }) {
  const session = scope
    ? await claimSession(ctx, hermes, scope, key, { signal: ctx.signal, now, sleep })
    : null;

  const headers = {
    "Idempotency-Key": `brainstem-${key}-g${record.generation}`
  };

  const memoryKey =
    scope ? memoryKeyFor(hermes, scope) : null;

  if (memoryKey) {
    headers["X-Hermes-Session-Key"] = memoryKey;
  }

  let accepted;

  try {
    accepted =
      await hermesRequest({
        baseUrl: hermes.url,
        token: hermes.token,
        method: "POST",
        path: "/v1/runs",
        headers,
        body: {
          input,
          ...(session?.sessionId ? { session_id: session.sessionId } : {}),
          ...(hermes.prompt.system ? { instructions: hermes.prompt.system } : {}),
          ...(hermes.model ? { model: hermes.model } : {})
        },
        signal: ctx.signal,
        timeoutMs: hermes.requestTimeoutMs
      });
  }
  catch (error) {
    if (scope) await releaseSession(ctx, scope, key);
    throw error;
  }

  const started = {
    generation: record.generation,
    runId: accepted.run_id,
    scope,
    startedAt: now()
  };

  await ctx.state.set(runKey, started);

  ctx.logger.info?.("hermes run started", {
    runId: started.runId,
    scope,
    sessionId: session?.sessionId ?? null,
    replayed: accepted.replayed === true
  });

  return started;
}

async function watchRun(ctx, hermes, record, { timeoutMs, now, sleep, signal }) {
  let sessionRecorded = false;

  for (;;) {
    if (signal?.aborted) {
      // Lease lost or shutting down: leave the run alone, a retried
      // delivery resumes watching it.
      throw signal.reason ?? new Error("aborted");
    }

    const status =
      await hermesRequest({
        baseUrl: hermes.url,
        token: hermes.token,
        path: `/v1/runs/${encodeURIComponent(record.runId)}`,
        signal,
        timeoutMs: hermes.requestTimeoutMs
      });

    if (!sessionRecorded && record.scope && status.session_id) {
      await recordSession(ctx, record.scope, deliveryKey(ctx), status.session_id);
      sessionRecorded = true;
    }

    if (TERMINAL.has(status.status)) {
      return status;
    }

    if (now() - record.startedAt >= timeoutMs) {
      return await timedOut(ctx, hermes, record, timeoutMs, signal);
    }

    await sleep(hermes.dispatch.pollIntervalMs, signal);
  }
}

/*
 * Past dispatch.timeoutMs: stop the run (onTimeout "stop") or leave
 * it running ("keep"). Either way the delivery fails for good, so it
 * shows up as dead instead of waiting forever.
 */
async function timedOut(ctx, hermes, record, timeoutMs, signal) {
  if (hermes.dispatch.onTimeout === "stop") {
    await hermesRequest({
      baseUrl: hermes.url,
      token: hermes.token,
      method: "POST",
      path: `/v1/runs/${encodeURIComponent(record.runId)}/stop`,
      signal,
      timeoutMs: hermes.requestTimeoutMs
    }).catch(error => {
      ctx.logger.warn?.("hermes run stop failed", { runId: record.runId, error: error.message });
    });
  }

  await releaseSession(ctx, record.scope ?? "", deliveryKey(ctx));

  const error = new Error(
    `Hermes run ${record.runId} did not finish within ${timeoutMs} ms (${hermes.dispatch.onTimeout === "stop" ? "stopped" : "left running"})`
  );
  error.permanent = true;
  throw error;
}

async function finish(ctx, runKey, record, scope, key, { completed, sessionId }) {
  // A retried delivery of a run that already completed: counted once.
  if (record.status === "completed") return;

  await ctx.state.set(runKey, {
    ...record,
    status: "completed"
  });

  if (scope) {
    await releaseSession(ctx, scope, key, { completed, sessionId });
  }
}

/*
 * A short, header-safe id for this delivery, the same on every
 * retry. Without an idempotency key (hand-built contexts) every call
 * is its own delivery.
 */
export function deliveryKey(ctx) {
  ctx.hermesDeliveryKey ??=
    createHash("sha256")
      .update(ctx.idempotencyKey ?? randomUUID())
      .digest("hex")
      .slice(0, 40);

  return ctx.hermesDeliveryKey;
}

export function abortableSleep(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error("aborted"));
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("aborted"));
    };

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
