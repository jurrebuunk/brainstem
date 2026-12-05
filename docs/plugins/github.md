# GitHub Input

Polls GitHub issues (input `issues`) and pull requests (input `pull_requests`) and emits Brainstem observations.

## Module

```js
"@brainstem-dev/plugin-github"
```

It replaces `@brainstem-dev/plugin-github-issues`, which still works as the same plugin under its old name: change `module`, nothing else.

## Config

```js
inputs: [
  {
    id: "github-my-repo-issues",
    module: "@brainstem-dev/plugin-github",
    input: "issues",
    config: {
      repo: "owner/repo",
      tokenEnv: "GITHUB_TOKEN",
      state: "all",
      perPage: 100,
      maxPages: 10,
      startFromNow: true
    }
  }
]
```

To watch every repository of a user or organization, including ones created later, use `owner` instead of `repo`:

```js
config: {
  owner: "my-name",
  exclude: ["scratch"],
  tokenEnv: "GITHUB_TOKEN",
  state: "open",
  emit: "new"
}
```

## Options

```js
repo       // one repository, owner/repo
owner      // or: a user or organization, polling all its repositories
exclude    // with owner: repository names to skip, "name" or "owner/name"
state      // default: all
perPage    // default: 100, capped at 100
maxPages   // default: 10
startFromNow // default: true; checkpoint current issues on first run without emitting
emit       // default: "changes"; "new" emits each issue once, when it first appears
minimumDecision // optional floor for every observation: "queue", "dispatch" or "escalate"
drafts     // pull_requests only: default false, draft pull requests are skipped
labels     // optional GitHub labels query
tokenEnv   // env var containing token
token      // string or { env: "GITHUB_TOKEN" }
```

## All of an owner's repositories

With `owner`, each poll lists the owner's repositories and then fetches the issues of each one, so a new repository is picked up on the next poll without a config change.

- **Which repositories:** archived ones and the ones in `exclude` are skipped, and for `issues` also ones with issues turned off. For an organization, every repository the token can see is polled. For a user, the private repositories are included when the token belongs to that user; otherwise only the public ones are.
- **Repositories seen for the first time:** a repository that appears after the first poll, for example a new or transferred one, brings only the issues opened since the last poll, not its backlog.
- **Errors:** a repository that fails is skipped with a warning, and the others are still polled. It is retried on the next poll.
- **Rate limits:** each poll makes one request per repository (more for large ones), plus the listing. A token allows 5000 requests an hour, so with 50 repositories keep `intervalMs` at a minute or more.

## Deduplication

The plugin stores a per-issue fingerprint in the input checkpoint. It emits an issue only when the issue is new to the checkpoint or when meaningful issue content changes, such as title, body, labels, comments count, state, or GitHub `updated_at`.

By default `startFromNow` is `true`, so the first poll records currently visible issues without emitting them. Set `startFromNow: false` if you want the first run to process existing matching issues.

With `emit: "new"` an issue is emitted once, when the plugin first sees it. Later comments, label changes, closing or reopening don't emit it again. Use it when each observation starts a piece of work, such as a kanban task, and updates would otherwise start it again.

## Pull requests

```js
{
  id: "github-pulls",
  module: "@brainstem-dev/plugin-github",
  input: "pull_requests",
  config: {
    owner: "my-name",
    tokenEnv: "GITHUB_TOKEN",
    state: "open",
    emit: "new",
    minimumDecision: "dispatch"
  }
}
```

The same options as `issues`, except `labels` (the pulls API can't filter on labels). Draft pull requests are skipped unless `drafts: true`, and aren't recorded, so a draft is emitted when it is marked ready for review.

With `minimumDecision: "dispatch"`, every new pull request is dispatched, for example to an agent that reviews and merges it. Pair it with a [profile](../configuration.md) whose thresholds are above 1 so the decision only comes from that floor.

```js
source.type = "github"
type = "pull_request"
state = "open" | "closed" | "merged"
id = "github:<owner/repo>:pull:<number>"
data = { number, author, labels, draft, head, headSha, base, createdAt, updatedAt, closedAt, mergedAt, url }
```

## Emitted observations

```js
source.type = "github"
type = "issue"
state = issue.state
```

`source.name` is the repository, `owner/repo`, also with `owner`.

Observation ID:

```text
github:<owner/repo>:issue:<number>
```

If an issue has a `security` label, the plugin sets:

```js
facts.minimum_decision = "dispatch"
```

`minimumDecision` raises that floor further when it is higher.

## Tokens

Public repositories may work without a token, but GitHub rate limits are stricter.

For private repositories or higher rate limits, set:

```sh
GITHUB_TOKEN=...
```

and configure:

```js
tokenEnv: "GITHUB_TOKEN"
```
