export async function fetchIssues(config, signal, repo = config.repo) {
  return await fetchItems(config, signal, repo, "issues");
}

export async function fetchPullRequests(config, signal, repo = config.repo) {
  return await fetchItems(config, signal, repo, "pulls");
}

async function fetchItems(config, signal, repo, kind) {
  const issues = [];

  for (let page = 1; page <= config.maxPages; page += 1) {
    const pageIssues =
      await fetchItemPage(
        config,
        repo,
        kind,
        page,
        signal
      );

    issues.push(
      ...pageIssues
    );

    if (pageIssues.length < config.perPage) {
      break;
    }
  }

  return issues;
}

/*
 * The "owner/name" of every repository config.owner owns: not archived,
 * not in config.exclude and, with requireIssues, issues turned on.
 *
 * An organization lists all its repositories the token can see. For
 * a user, /users/{owner}/repos lists public ones only, so when the
 * token belongs to that user its own listing (private ones too) is
 * used instead.
 */
export async function fetchOwnerRepos(config, signal, { requireIssues = true } = {}) {
  const account =
    await githubGet(
      config,
      new URL(`https://api.github.com/users/${config.owner}`),
      signal,
      config.owner
    );

  let repos;

  if (account.type === "Organization") {
    repos = await fetchRepoPages(config, `orgs/${config.owner}/repos`, { type: "all" }, signal);
  }
  else {
    repos = [];

    if (config.token) {
      repos = (
        await fetchRepoPages(config, "user/repos", { affiliation: "owner" }, signal)
      ).filter(repo => sameLogin(repo.owner?.login, config.owner));
    }

    if (repos.length === 0) {
      repos = await fetchRepoPages(config, `users/${config.owner}/repos`, { type: "owner" }, signal);
    }
  }

  const exclude =
    new Set(config.exclude.map(name => name.toLowerCase()));

  return repos
    .filter(repo =>
      !repo.archived &&
      !repo.disabled &&
      (!requireIssues || repo.has_issues !== false) &&
      !exclude.has(repo.full_name.toLowerCase())
    )
    .map(repo => repo.full_name)
    .sort();
}

async function fetchRepoPages(config, path, params, signal) {
  const repos = [];

  for (let page = 1; page <= config.maxPages; page += 1) {
    const url =
      new URL(`https://api.github.com/${path}`);

    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }

    url.searchParams.set("per_page", "100");
    url.searchParams.set("page", String(page));

    const pageRepos =
      await githubGet(config, url, signal, config.owner);

    repos.push(
      ...pageRepos
    );

    if (pageRepos.length < 100) {
      break;
    }
  }

  return repos;
}

function sameLogin(a, b) {
  return typeof a === "string" && a.toLowerCase() === b.toLowerCase();
}

async function fetchItemPage(config, repo, kind, page, signal) {
  const url =
    new URL(
      `https://api.github.com/repos/${repo}/${kind}`
    );

  url.searchParams.set("state", config.state);
  url.searchParams.set("per_page", String(config.perPage));
  url.searchParams.set("page", String(page));
  url.searchParams.set("sort", config.sort);
  url.searchParams.set("direction", config.direction);

  // The pulls API has no labels filter.
  if (config.labels && kind === "issues") {
    url.searchParams.set(
      "labels",
      config.labels
    );
  }

  return await githubGet(config, url, signal, repo);
}

async function githubGet(config, url, signal, target) {
  const headers = {
    accept: "application/vnd.github+json",
    "user-agent": "brainstem"
  };

  if (config.token) {
    headers.authorization =
      `Bearer ${config.token}`;
  }

  const response =
    await fetch(url, {
      headers,
      signal
    });

  if (!response.ok) {
    throw new Error(
      githubErrorMessage(target, response, config.owner ? "owner" : "repo")
    );
  }

  return await response.json();
}

function githubErrorMessage(target, response, field) {
  let hint = "";

  if (response.status === 404) {
    hint = field === "owner"
      ? " Check that config.owner is a real GitHub user or organization and that the token can read the repository."
      : " Check that config.repo is a real 'owner/repo' repository. For private repositories, set GITHUB_TOKEN or config.tokenEnv.";
  }
  else if (response.status === 401) {
    hint =
      " Check that the GitHub token is valid.";
  }
  else if (response.status === 403) {
    hint =
      " Check token permissions or GitHub rate limits.";
  }

  return `GitHub request failed for ${target}: ${response.status} ${response.statusText}.${hint}`;
}
