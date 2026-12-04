/*
 * Sessions: which deliveries continue one Hermes conversation, and
 * one run at a time per session.
 *
 * Plugin state `session:<scope>` holds
 *   { sessionId, period, turns, startedAt, activeRun: { key, at } | null }
 * sessionId is null until the first run of a session reports it
 * (a run without session_id starts a new Hermes session).
 */
export function sessionScope(hermes, output) {
  const payload =
    output.payload;

  const observation =
    payload.observation.payload;

  // A reply sent back for another attempt stays in its session
  // (not another agent's answer handed on to this one).
  if (
    typeof observation.data?.hermes?.scope === "string" &&
    observation.source?.name === hermes.name
  ) {
    return observation.data.hermes.scope;
  }

  if (hermes.session.scope === "global") {
    return "global";
  }

  if (hermes.session.scope === "source") {
    return `source:${observation.source.type}/${observation.source.name}`;
  }

  const inputId =
    payload.input?.id ??
    payload.origin?.id ??
    null;

  return inputId ? `input:${inputId}` : "global";
}

/*
 * The rotation period `now` falls in: a new period means a new
 * session.
 */
export function periodOf(rotate, now) {
  if (!rotate) {
    return "all";
  }

  if (rotate.everyMs) {
    return String(Math.floor(now / rotate.everyMs));
  }

  // The local date at `now - at`: the day starts at `at` local time.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: rotate.timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date(now - rotate.atMinutes * 60_000));
}

export function memoryKeyFor(hermes, scope) {
  if (!hermes.session.memoryKey) {
    return null;
  }

  return hermes.session.memoryKey
    .replaceAll("{scope}", scope)
    .replace(/[^\x21-\x7e]/g, "_")
    .slice(0, 200);
}

/*
 * Wait until this delivery may run in its session, then claim it.
 * Resolves to the session ({ sessionId, ... }). Another delivery's
 * claim older than `staleMs` is taken over (a core that died).
 */
export async function claimSession(ctx, hermes, scope, key, {
  signal,
  now = Date.now,
  sleep
}) {
  const stateKey =
    `session:${scope}`;

  const staleMs =
    hermes.dispatch.timeoutMs + 5 * 60_000;

  const waitUntil =
    now() + hermes.dispatch.timeoutMs;

  for (;;) {
    let claimed = null;

    await ctx.state.update(stateKey, current => {
      const at =
        now();

      const period =
        periodOf(hermes.session.rotate, at);

      let session =
        current ? { ...current } : null;

      if (
        !session ||
        session.period !== period ||
        (hermes.session.maxTurns && session.turns >= hermes.session.maxTurns)
      ) {
        session = {
          sessionId: null,
          period,
          turns: 0,
          startedAt: at,
          activeRun: null
        };
      }

      if (
        session.activeRun &&
        session.activeRun.key !== key &&
        at - session.activeRun.at < staleMs
      ) {
        return undefined;
      }

      session.activeRun = { key, at };
      claimed = session;
      return session;
    });

    if (claimed) {
      return claimed;
    }

    if (now() >= waitUntil) {
      throw new Error(
        `Hermes session ${scope} stayed busy for ${hermes.dispatch.timeoutMs} ms`
      );
    }

    await sleep(hermes.dispatch.pollIntervalMs, signal);
  }
}

/*
 * The run started: remember its session id (Hermes names a new
 * session after its first run).
 */
export async function recordSession(ctx, scope, key, sessionId) {
  if (!sessionId) return;

  await ctx.state.update(`session:${scope}`, current => {
    if (current?.activeRun?.key !== key || current.sessionId === sessionId) {
      return undefined;
    }

    return { ...current, sessionId };
  });
}

/*
 * The run is over: free the session, count the turn when it
 * completed.
 */
export async function releaseSession(ctx, scope, key, { completed = false, sessionId = null } = {}) {
  await ctx.state.update(`session:${scope}`, current => {
    if (!current) return undefined;

    const mine =
      current.activeRun?.key === key;

    const sameSession =
      !sessionId || !current.sessionId || current.sessionId === sessionId;

    if (!mine && !(completed && sameSession)) {
      return undefined;
    }

    return {
      ...current,
      sessionId: current.sessionId ?? (mine ? sessionId : null),
      turns: current.turns + (completed && sameSession ? 1 : 0),
      activeRun: mine ? null : current.activeRun
    };
  });
}
