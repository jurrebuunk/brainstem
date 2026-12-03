# @brainstem-dev/plugin-matrix

Post chat messages to Matrix (replies to the message an observation came from, Markdown), and read Matrix rooms and direct messages as input.

A [Brainstem](https://github.com/jurrebuunk/brainstem) destination and input plugin.

## Install

```sh
brainstem plugins add @brainstem-dev/plugin-matrix
```

## Use

```js
destinations: [{
  id: "my-matrix",
  module: "@brainstem-dev/plugin-matrix",
  destination: "message",
  config: { /* see the documentation */ }
}]
```

```js
inputs: [{
  id: "my-matrix-rooms",
  module: "@brainstem-dev/plugin-matrix/input",
  input: "messages",
  config: { /* see the documentation */ }
}]
```

Configuration and examples: [destination](https://github.com/jurrebuunk/brainstem/blob/main/docs/matrix-destination.md), [input](https://github.com/jurrebuunk/brainstem/blob/main/docs/matrix-input.md).
