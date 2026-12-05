# @brainstem-dev/plugin-github

Turn GitHub issues and pull requests into observations, for one repository or every repository of a user or organization.

A [Brainstem](https://github.com/jurrebuunk/brainstem) input plugin. It replaces `@brainstem-dev/plugin-github-issues`.

## Install

```sh
brainstem plugins add @brainstem-dev/plugin-github
```

## Use

```js
inputs: [
  { id: "my-issues", module: "@brainstem-dev/plugin-github", input: "issues", config: { owner: "me" } },
  { id: "my-pulls", module: "@brainstem-dev/plugin-github", input: "pull_requests", config: { owner: "me" } }
]
```

Configuration and examples: [docs/plugins/github.md](https://github.com/jurrebuunk/brainstem/blob/main/docs/plugins/github.md).
