/*
 * Shared by the issues and pull_requests inputs.
 *
 * emit: "changes" (default) emits an item when it is new or its content
 * changed; "new" emits each one once, when it first appears, so later
 * comments, label changes and closing don't produce new observations.
 */
const EMIT = ["changes", "new"];

const DECISIONS = ["queue", "dispatch", "escalate"];

/*
 * repo   one repository, "owner/name"
 * owner  a user or organization: every repository it owns, including
 *        ones created later; archived repositories, those in `exclude`
 *        and (for issues) repositories with issues turned off are skipped
 *
 * minimumDecision  floor for every observation ("queue", "dispatch" or
 *                  "escalate"), e.g. to hand every pull request to an agent
 * drafts           pull_requests only: include draft pull requests (default
 *                  false; a draft is picked up when it is marked ready)
 */
export function normalizeConfig(config) {
  const repo = config.repo;
  const owner = config.owner;

  if (Boolean(repo) === Boolean(owner)) {
    throw new Error(
      "GitHub input requires config.repo ('owner/name') or config.owner, not both"
    );
  }

  const exclude = config.exclude ?? [];

  if (
    !Array.isArray(exclude) ||
    exclude.some(name => typeof name !== "string")
  ) {
    throw new Error(
      "GitHub input config.exclude must be a list of repository names"
    );
  }

  const perPage = config.perPage ?? 100;
  const maxPages = config.maxPages ?? 10;

  validatePositiveInteger(perPage, "perPage");
  validatePositiveInteger(maxPages, "maxPages");

  const emit = config.emit ?? "changes";

  if (!EMIT.includes(emit)) {
    throw new Error(
      `GitHub input config.emit must be ${EMIT.map(value => `'${value}'`).join(" or ")}`
    );
  }

  const minimumDecision = config.minimumDecision ?? null;

  if (minimumDecision !== null && !DECISIONS.includes(minimumDecision)) {
    throw new Error(
      `GitHub input config.minimumDecision must be one of ${DECISIONS.join(", ")}`
    );
  }

  return {
    repo: repo ?? null,
    owner: owner ?? null,
    exclude: exclude.map(name => name.includes("/") ? name : `${owner}/${name}`),
    state: config.state ?? "all",
    perPage: Math.min(perPage, 100),
    maxPages,
    labels: config.labels,
    sort: config.sort ?? "updated",
    direction: config.direction ?? "desc",
    startFromNow: config.startFromNow ?? true,
    emit,
    minimumDecision,
    drafts: config.drafts === true,
    token: resolveToken(config)
  };
}

function resolveToken(config) {
  if (typeof config.token === "string") {
    return config.token;
  }

  if (
    config.token &&
    typeof config.token === "object" &&
    typeof config.token.env === "string"
  ) {
    return process.env[config.token.env];
  }

  if (config.tokenEnv) {
    return process.env[config.tokenEnv];
  }

  return process.env.GITHUB_TOKEN;
}

function validatePositiveInteger(value, name) {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(
      `GitHub input config.${name} must be an integer >= 1`
    );
  }
}
