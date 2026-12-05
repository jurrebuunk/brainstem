import { createHash } from "node:crypto";

export function shouldEmitIssueObservation({
  config,
  checkpoint,
  observation
}) {
  const issues = checkpoint?.issues ?? {};
  const previous = issues[issueKey(config, observation.payload)];
  const fingerprint = fingerprintIssueObservation(
    observation.payload
  );

  const firstRun = !checkpoint?.issues;

  return {
    emit:
      !(firstRun && config.startFromNow) &&
      !olderThanNewRepo(config, checkpoint, observation.payload) &&
      (config.emit === "new"
        ? previous === undefined
        : previous?.fingerprint !== fingerprint),

    fingerprint
  };
}

/*
 * A repository an owner input hasn't polled before (created, transferred
 * or unarchived since, or failing until now) brings only the issues
 * opened since the last poll, not its whole backlog.
 */
function olderThanNewRepo(config, checkpoint, payload) {
  if (
    !config.owner ||
    !checkpoint?.issues ||
    (checkpoint.repos ?? []).includes(payload.source.name)
  ) {
    return false;
  }

  const created = Date.parse(payload.data.createdAt ?? "");
  const lastPolled = Date.parse(checkpoint.lastPolledAt ?? "");

  return !(created > lastPolled);
}

export function nextIssueCheckpoint({
  config = {},
  checkpoint,
  observations,
  repos,
  now = new Date().toISOString()
}) {
  const issues = {
    ...(checkpoint?.issues ?? {})
  };

  for (const observation of observations) {
    const payload = observation.payload;

    issues[issueKey(config, payload)] = {
      fingerprint: fingerprintIssueObservation(payload),
      state: payload.state,
      updatedAt: payload.data.updatedAt ?? null,
      lastSeenAt: now
    };
  }

  const next = {
    issues,
    lastPolledAt: now
  };

  if (repos) {
    next.repos = [
      ...new Set([...(checkpoint?.repos ?? []), ...repos])
    ].sort();
  }

  return next;
}

/*
 * One repository keys issues by number; an owner's repositories share
 * the checkpoint, so their keys are "owner/name#number".
 */
function issueKey(config, payload) {
  return config.owner
    ? `${payload.source.name}#${payload.data.number}`
    : payload.data.number;
}

export function fingerprintIssueObservation(payload) {
  return hashStable({
    source: payload.source,
    type: payload.type,
    state: payload.state,
    title: payload.title,
    message: payload.message,
    facts: payload.facts ?? {},
    data: payload.data ?? {}
  });
}

function hashStable(value) {
  return createHash("sha256")
    .update(stableStringify(value))
    .digest("hex");
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }

  return (
    "{" +
    Object.keys(value)
      .sort()
      .map(key =>
        `${JSON.stringify(key)}:${stableStringify(value[key])}`
      )
      .join(",") +
    "}"
  );
}
