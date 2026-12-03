# @brainstem-dev/plugin-hermes

Send Brainstem decisions to a [Hermes](https://hermes-agent.nousresearch.com) agent: `queue` becomes a task on the agent's kanban board, `dispatch` a run in the agent's session for that input, watched until it's done. The reply can go back to the core.

A [Brainstem](https://github.com/jurrebuunk/brainstem) destination plugin.

## Use

```js
destinations: [{
  id: "bitch",
  module: "@brainstem-dev/plugin-hermes",
  decisions: ["queue", "dispatch"],
  config: { url: "http://hermes.hermes-bitch.svc.cluster.local:8642", tokenEnv: "HERMES_BITCH_TOKEN" /* see the documentation */ }
}]
```

Configuration and examples: [docs/plugins/hermes.md](https://github.com/jurrebuunk/brainstem/blob/main/docs/plugins/hermes.md).
