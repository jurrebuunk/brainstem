export function toObservation(ctx, repo, issue, config = {}) {
  const labels =
    issue.labels
      .map(label => label.name)
      .sort();

  const facts = minimumFacts(
    config.minimumDecision,
    labels.includes("security") ? "dispatch" : null
  );

  return ctx.observation({
    id: `github:${repo}:issue:${issue.number}`,

    source: {
      type: "github",
      name: repo
    },

    type: "issue",
    state: issue.state,

    title: issue.title,
    message: issue.body ?? "",

    facts,

    data: {
      number: issue.number,
      author: issue.user?.login ?? null,
      labels,
      comments: issue.comments,
      createdAt: issue.created_at ?? null,
      updatedAt: issue.updated_at ?? null,
      closedAt: issue.closed_at ?? null,
      url: issue.html_url
    }
  });
}

/*
 * A pull request: type "pull_request", state "open", "closed" or
 * "merged". The list API has no comment count; head and base are branch
 * names, headSha the commit to check.
 */
export function toPullRequestObservation(ctx, repo, pull, config = {}) {
  const labels =
    (pull.labels ?? [])
      .map(label => label.name)
      .sort();

  return ctx.observation({
    id: `github:${repo}:pull:${pull.number}`,

    source: {
      type: "github",
      name: repo
    },

    type: "pull_request",
    state: pull.merged_at ? "merged" : pull.state,

    title: pull.title,
    message: pull.body ?? "",

    facts: minimumFacts(config.minimumDecision),

    data: {
      number: pull.number,
      author: pull.user?.login ?? null,
      labels,
      draft: pull.draft === true,
      head: pull.head?.ref ?? null,
      headSha: pull.head?.sha ?? null,
      base: pull.base?.ref ?? null,
      createdAt: pull.created_at ?? null,
      updatedAt: pull.updated_at ?? null,
      closedAt: pull.closed_at ?? null,
      mergedAt: pull.merged_at ?? null,
      url: pull.html_url
    }
  });
}

const ORDER = ["queue", "dispatch", "escalate"];

function minimumFacts(...decisions) {
  const highest = decisions
    .filter(Boolean)
    .sort((a, b) => ORDER.indexOf(b) - ORDER.indexOf(a))[0];

  return highest ? { minimum_decision: highest } : {};
}
