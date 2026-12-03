# Configuration

Brainstem uses a local JavaScript config file.

Create one from the example:

```sh
cp brainstem.config.example.mjs brainstem.config.mjs
```

`brainstem.config.mjs` is ignored by git so local URLs, room IDs, and environment references do not get committed.

Run with the default config path:

```sh
node brainstem.mjs --once
```

Or pass a config explicitly:

```sh
node brainstem.mjs --config ./my.config.mjs --once
```

## Top-level shape

```js
export default {
  inputs: [],
  destinations: [],
  runtime: {},
  policy: {},
  laya: {},
  profiles: {}   // optional, see Decision profiles
};
```

## Inputs

Inputs are configured plugin instances:

```js
inputs: [
  {
    id: "api-health",
    module: "@brainstem-dev/plugin-http-health",
    input: "check",
    retry: {
      attempts: 3,
      minDelayMs: 1000,
      maxDelayMs: 10000,
      factor: 2
    },
    config: {
      url: "https://example.com/health"
    }
  }
]
```

Use stable `id` values. Input checkpoints use this ID.

## Destinations

Destinations receive matching decision events:

```js
destinations: [
  {
    module: "@brainstem-dev/plugin-log-decisions",
    destination: "default",
    decisions: ["queue", "dispatch", "escalate"],
    routes: "all",
    sources: "all",
    types: "all",
    config: {
      prefix: "brainstem"
    }
  }
]
```

Filters:

- `decisions`: array or `"all"`
- `routes`: array or `"all"`
- `sources`: array or `"all"`
- `types`: array or `"all"`

## Runtime state

```js
runtime: {
  logging: {
    level: "info",
    format: "pretty"
  },

  database: {
    // optional; BRAINSTEM_DATABASE_URL is used when url is omitted
    url: "sqlite:data/brainstem.sqlite"
    // or url: "postgres://brainstem:secret@db:5432/brainstem"

    // Postgres connection pool, per process (defaults shown). The
    // timeouts make queries fail fast and retry during a failover or
    // network partition instead of hanging on a dead connection.
    // pool: { max: 10, connectionTimeoutMillis: 10000, queryTimeoutMs: 30000, idleTimeoutMillis: 30000 }
  },

  records: {
    pruneAfterDays: 90
  },

  retry: {
    attempts: 3,
    minDelayMs: 1000,
    maxDelayMs: 30000,
    factor: 2
  },

  startupRetry: {
    attempts: 3,
    minDelayMs: 5000,
    maxDelayMs: 60000,
    factor: 2
  },

  queue: {
    // durable decide/deliver jobs; see docs/delivery-pipeline.md
    pollIntervalMs: 1000,
    leaseMs: 60000,
    decide: { concurrency: 4, retry: { attempts: 5, minDelayMs: 1000, maxDelayMs: 60000, factor: 2 } },
    deliver: { concurrency: 4, retry: { attempts: 8, minDelayMs: 5000, maxDelayMs: 900000, factor: 3 } }
  },

  deliveries: {
    pruneAfterDays: 14
  },

  // Optional: this process's id in telemetry, the job queue and the
  // core registry. Default: BRAINSTEM_CORE_ID, else <hostname>:<pid>:<random>.
  // coreId: "core-1",

  cores: {
    // Registry heartbeat (see docs/web-ui.md#topology). Active whenever the
    // runtime uses a database; enabled: false turns it off.
    heartbeatMs: 5000
  },

  handoff: {
    // destinations handing observations back to the core (ctx.emit)
    maxDepth: 2,
    maxPerDelivery: 5
  },

  api: {
    // optional: backend-owned telemetry history, stats, SSE, and config API
    enabled: true,
    host: "127.0.0.1",
    port: 5174
    // oidc: { issuer, clientId, ... }: single sign-on, see Web UI
  },

  telemetry: {
    // optional: send structured runtime events to a custom receiver.
    // When api.enabled is true and telemetry.url is omitted, Brainstem sends to its own backend API.
    snapshotIntervalMs: 5000
  },

  laya: {
    cacheDir: "data/laya-cache"
    // or modelDir: "data/laya-model"
  }
}
```

`runtime.database` selects the single database that holds records, checkpoints, plugin state, telemetry, stats and auth (see [State](state.md)). The URL is resolved in this order:

1. `runtime.database.url`
2. `BRAINSTEM_DATABASE_URL`
3. `runtime.database.path` (shorthand for `sqlite:<path>`)
4. `sqlite:data/brainstem.sqlite`

URL formats: `sqlite:<relative path>`, `sqlite:/absolute/path`, `postgres://user:pass@host:5432/db`. Keep Postgres passwords out of committed config by setting `BRAINSTEM_DATABASE_URL` in `.env` instead of `url`. The `brainstem migrate` commands use the same resolution; see [CLI](cli.md#database-commands).

1.x settings `runtime.records.type/path`, `runtime.checkpoints` and `runtime.api.telemetryDbPath` pointed at separate files. Since 1.3 those files are only read, once: automatically on first start, or by hand with `brainstem migrate import-v1`.

`runtime.logging` controls application/runtime logs. These are separate from the optional `log-decisions` destination.

- `level`: `debug`, `info`, `warn`, `error`, or `silent`
- `format`: `pretty` or `json`

Use `pretty` for local/Docker Compose logs and `json` when shipping logs to a collector.

`runtime.startupRetry` controls retries while starting the core. This is useful because the first startup may download the Laya model bundle and can fail on temporary network/DNS timeouts.

`runtime.retry` controls retries of a failing input poll.

`runtime.queue` configures the durable pipeline: concurrency and retry policy of the `decide` and `deliver` stages, job leases, and the transport (`database` by default, `memory` when checkpoints are not in the database). A destination entry may set its own `retry`. `runtime.deliveries.pruneAfterDays` sets how long delivered rows stay in the delivery log. See [Delivery pipeline](delivery-pipeline.md).

Give each destination entry a unique `id`. It is part of every delivery's idempotency key; without it the id depends on the entry's position in `destinations`.

`runtime.destinations.blockInputOnFailure` from 1.x is ignored. Deliveries are retried per destination and never block input checkpoints.

`runtime.telemetry` sends structured runtime events to an HTTP endpoint such as the Web UI. It emits snapshots, input poll events, observations, decisions, destination activity, failures, and plugin logs.

`runtime.laya` is passed to `Laya.load()`. Useful options:

- `cacheDir`: where downloaded Laya model files are cached
- `modelDir`: use a pre-downloaded model directory and skip network downloads (also `BRAINSTEM_LAYA_MODEL_DIR`, for example the mounted `brainstem-models` image)
- `workers`: run Laya in this many worker threads (default 0: in the main thread). Changed observations are then evaluated in parallel, up to `workers` at a time, and never block the event loop. Each worker holds its own model session, so memory grows with it. `--decide-concurrency N` sets this and `queue.decide.concurrency` together.
- `remote`: ask a Laya endpoint instead of running the model in the process (see below).

### Local or remote Laya

Brainstem runs Laya in one of two modes. Both ask the same questions and get answers in the same shape, so the policy, routing and decisions don't depend on the mode.

- **Local** (default): the `@receptron/laya` model runs in the process (or in `workers` threads). It needs the model files (`modelDir`, the `brainstem-models` image, or a ~1.9 GB download) and about 1.5 GB of memory.
- **Remote**: the core sends each question to an HTTP endpoint. It downloads and loads no model, so the process is stateless and small (a few hundred MB) and starts in seconds. Configuring a URL selects it; `workers`, `modelDir`, `cacheDir` and `download` are then ignored.

```js
runtime: {
  laya: {
    remote: {
      url: "https://ai.example.org",   // the /v1/... path is added
      api: "decisions",                // or "systemone"
      model: "typesafe/auto",
      apiKeyEnv: "BRAINSTEM_LAYA_API_KEY",
      timeoutMs: 600000,
      concurrency: 4
    }
  }
}
```

| Option | Env override | Default | |
|---|---|---|---|
| `url` | `BRAINSTEM_LAYA_URL` | – | Endpoint base URL. Setting it selects remote mode. |
| `api` | `BRAINSTEM_LAYA_API` | `decisions` | `decisions`: Bifrost's `POST /v1/decisions` (`{ model, state, questions }`, answers as `kind`/`value`). `systemone`: Jev / laya-serve `POST /v1/systemone` (answers in Laya's own shape). |
| `model` | `BRAINSTEM_LAYA_MODEL` | – | Required for `decisions` (for example `typesafe/auto`). Sent to `systemone` only when set. |
| `apiKeyEnv` | – | `BRAINSTEM_LAYA_API_KEY` | Name of the environment variable holding the API key, sent as `Authorization: Bearer`. `BRAINSTEM_LAYA_API_KEY` always wins when set. The key itself never goes in the config, and is never logged or put in errors. |
| `timeoutMs` | `BRAINSTEM_LAYA_TIMEOUT_MS` | `600000` | Per request. Long-context questions can take minutes on a CPU endpoint. |
| `concurrency` | `BRAINSTEM_LAYA_CONCURRENCY` | `4` | Changed observations evaluated in parallel per process. Keep `runtime.queue.decide.concurrency` (default 4) at least as high. |

The environment variables win over the config, so a deployment can switch a stored config to remote mode without editing it.

Starting a core checks the options (URL, API, model, key) and fails at once when one is missing, but makes no request: an endpoint that is down or rejects the key fails the first evaluation instead, with the HTTP status and the endpoint's message, and the decide queue retries it like any other failed job. A local model that can't load fails startup instead. Every answer is checked: a question without an answer, or with an answer of another type, fails the evaluation.

Decisions made by a remote endpoint are cached separately from local ones: the decision cache key includes the remote `url`, `api` and `model` (not the key, timeout or concurrency), so switching backend or model re-evaluates observations once. A config reload that changes any remote option reconnects; switching between local and remote works on reload too.

Graceful shutdown and input scheduling:

```js
runtime: {
  shutdown: { timeoutMs: 25000 },  // SIGTERM: let in-flight work finish this long
  inputs: { leaseMs: 30000, concurrency: 16 }  // see delivery-pipeline.md#input-scheduling
}
```

## Versioned config

By default the config is this file (`configSource: "file"`). The Web UI shows it read-only, and the API never writes or executes config files.

To edit config in the UI, or to run several cores, store it in the database:

```sh
node brainstem.mjs config import --comment "initial"
BRAINSTEM_CONFIG_SOURCE=database node brainstem.mjs
```

- Every save is a new, immutable version in `config_versions`, validated against the [JSON Schema](../src/config/schema.mjs) (`GET /api/config/schema`). One version is active.
- Saves in the UI or through `PUT /api/config` send `If-Match` with the version they edited. When someone else activated another version meanwhile, the save fails with 409 instead of overwriting their change.
- Activating a version (`brainstem config activate <id>`, or **Activate** in the UI) is a rollback. Running cores reload the active version without a restart: claiming stops, in-flight work finishes, inputs and destinations reload, and work resumes. A version that fails to load is logged, and the previous one keeps running.
- Stored config must be plain data: functions (such as agentOS `tools.*.run`) can't be stored, and `config import` reports where they are.
- Bootstrap settings stay per process, in the file or the environment: `runtime.database`, `api`, `logging`, `telemetry`, `coreId`, `role`, `queues`. They are left out on import, and a process's own values win. Without a config file, the environment covers them: `BRAINSTEM_DATABASE_URL`, `BRAINSTEM_LOG_LEVEL`/`_FORMAT`, `BRAINSTEM_TELEMETRY_URL`/`_TOKEN`, `BRAINSTEM_CORE_ID`, `BRAINSTEM_ROLE` and `BRAINSTEM_QUEUES`.
- `brainstem config export` writes a version back as a config module (GitOps, backups).
- `brainstem config import --if-empty` stores the file only while no version exists (seeding on first install).

Hot reload covers inputs, destinations, policy, Laya questions and load options (including `runtime.laya.remote`), `runtime.queue` (not `transport`), `inputs` (not `scheduling`), `handoff` and `shutdown`. The other settings need a restart.

## Secrets

Do not commit tokens. Put them in `.env`:

```sh
GITHUB_TOKEN=...
MATRIX_ACCESS_TOKEN=...
```

Reference them from config:

```js
config: {
  tokenEnv: "GITHUB_TOKEN"
}
```

`brainstem.mjs` loads `.env` automatically. Existing shell environment variables take precedence.

## Policy and Laya

The `policy` section controls thresholds for `queue` and `dispatch`.

The `laya.questions` section defines the bounded local questions Brainstem asks Laya.

Most users should start from `brainstem.config.example.mjs` and only edit inputs and destinations.

## Decision profiles

`policy` and `laya.questions` are written for one kind of observation: health checks, issues and logs, where the questions are "is this a problem?" and "can an agent fix it?". Other sources need other questions. A chat message is not a problem, but it may still need an answer.

A profile is a named set of policy and questions. An input picks one with `profile`, and the core decides that input's observations with it:

```js
profiles: {
  // Security feeds: ask a security question, and queue more readily.
  security: {
    policy: {
      queue: { actionable: 0.4, severity: 1 }
    },
    laya: {
      questions: {
        attention: {
          type: "noul",
          instructions: "Does this event show unauthorized access, an attack or a weakening of security?"
        }
      }
    }
  }
},

inputs: [
  { id: "auth-log", module: "@brainstem-dev/plugin-log-file", input: "lines", profile: "security", config: { ... } }
]
```

- **Merging:** a profile overrides one policy section (`dispatch`, `queue`, `actionableQueue`) or one question at a time. Everything it leaves out comes from the top-level `policy` and `laya.questions`. In the example, `actionable`, `severity` and `route` stay the global questions.
- **Thresholds above 1:** Laya's answers are between 0 and 1, so a threshold above 1 can't be reached. A profile with `dispatch`, `queue` and `actionableQueue` all above 1 never raises anything by itself, and only an input's `minimum_decision` does (see [Matrix input: chat messages](matrix-input.md#deciding-on-chat-messages)).
- **Defaults:** inputs without a `profile` use the top-level `policy` and `laya` as before.
- **Handoffs:** a destination entry can also have a `profile`. The observations it hands back to the core (`ctx.emit`) are decided with that profile.
- **Records:** decisions made under a profile carry `profile` in the decision payload. Each profile has its own decision cache, so the same observation decided under another profile is evaluated again.
- **Validation:** profile names may use letters, digits, `.`, `_` and `-`, and a `profile` that doesn't exist in `profiles` fails config validation.
- **Changes:** changing a profile takes effect on the next decision (hot reload), like `policy` and `laya`.

`facts.minimum_decision` from an input still applies on top of any profile.

Check new questions against real examples before relying on them. Laya reads short, bounded questions, and fine distinctions can score close together.
