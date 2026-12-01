<h1 align="center"><img src="docs/assets/brainstem-banner.png" alt="Brainstem: local-first decision runtime for autonomous operations" width="100%"></h1>

[![Release](https://img.shields.io/github/v/release/jurrebuunk/brainstem?label=release)](https://github.com/jurrebuunk/brainstem/releases/latest)
[![License: ISC](https://img.shields.io/badge/license-ISC-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D24-339933?logo=node.js&logoColor=white)](package.json)
[![Status](https://img.shields.io/badge/status-stable-brightgreen.svg)](CHANGELOG.md)
[![Plugin API](https://img.shields.io/badge/plugin%20API-inputs%20%7C%20destinations-purple.svg)](docs/input-plugins.md)

Brainstem is a local-first decision runtime for autonomous operations. It watches systems, normalizes observations, makes small bounded decisions locally, and only wakes people, automations, or agents when something actually needs attention.

> Keep expensive agents asleep until the signal is real.

![Brainstem Flow view](docs/assets/brainstem-flow.png)

## Why Brainstem exists

Most agent systems start from a prompt. Brainstem starts from reality: health checks, issues, inboxes, certificates, webhooks, and other operational inputs. It turns noisy external state into durable decisions that can be routed safely.

Brainstem is designed to be:

- **Local-first** — runs as a Node process with SQLite; no hosted control plane required.
- **Headless by default** — the runtime owns polling, decisions, routing, checkpoints, records, and telemetry.
- **Observable** — backend API persists event history, stats, live SSE, and raw envelopes.
- **Secure enough to leave running** — first-run admin setup, Argon2id passwords, single sign-on through OpenID Connect (Keycloak and others) with roles from the provider, persistent sessions, CSRF protection, RBAC, and optional machine bearer tokens.
- **Plugin-shaped** — inputs observe the world; destinations notify, log, post, or start an agent runner.
- **Simple to operate** — one repo, one image. A single node runs on SQLite with no extra infrastructure; when you need HA or more throughput, the same image scales out on Postgres alone (no broker), with a Helm chart for Kubernetes.

## Product shape

```text
Inputs                         Brainstem Core                    Destinations
------                         --------------                    ------------
HTTP health ─────────────┐     checkpoints/dedupe ─┐             Matrix room
GitHub issues ───────────┼──▶  Laya signals        ├──▶ route ─▶ HTTP JSON / Web UI
Email / IMAP ────────────┤     policy thresholds   ┘             opencode runner
TLS certificates ────────┘     durable records                   agent runners · logs
```

The runtime emits structured telemetry to the backend API. The Web UI is presentation-only: it renders flow, history, stats, config, users, and roles from backend-owned state.

## Screenshots

### Live flow

Inputs, the core pool and destinations, with live counters. Click the core pool for a per-core overview: every core's queues, config version and recent work, with a filter per core. Click any node to inspect its polls, decisions and deliveries.

![Brainstem core pool overview](docs/assets/brainstem-cores.png)

### Deliveries

The durable pipeline: queue depth per stage, the delivery log with each delivery's idempotency key, and dead jobs to redrive or discard once the receiver is fixed.

![Brainstem Deliveries page](docs/assets/brainstem-deliveries.png)

### Versioned config

With the config in the database, every save is a validated version with an author and a note. Saves are guarded against concurrent edits, and every core reloads the active version. Roll back by activating an older one.

![Brainstem versioned config editor](docs/assets/brainstem-config.png)

### Persistent stats

Stats are derived from telemetry and stored in the database, so charts and counters survive restarts.

![Brainstem Stats view](docs/assets/brainstem-stats.png)

### First-run onboarding

Brainstem ships without default credentials. The first visit creates the initial administrator through a guided setup flow.

![Brainstem first-run onboarding](docs/assets/brainstem-onboarding.png)

### Authenticated administration

Administrators can create, disable, and delete users; create and delete custom roles; and inspect backend-enforced permissions. Built-in roles are locked to preserve a safe recovery path.

![Brainstem Users settings](docs/assets/brainstem-users.png)

![Brainstem Roles settings](docs/assets/brainstem-roles.png)

## What Brainstem does

- Polls configured input plugins.
- Converts source data into standardized observations.
- Deduplicates source state with checkpoints.
- Deduplicates semantic decisions with durable SQLite records.
- Uses [Laya](https://github.com/receptron/laya) for bounded local decisions, in the process or through a remote Laya endpoint ([Local or remote Laya](docs/configuration.md#local-or-remote-laya)).
- Produces decision envelopes: `ignore`, `queue`, `dispatch`, or `escalate`.
- Routes decisions by level, route, source, and type.
- Sends matching decisions to destination plugins.
- Persists telemetry, event history, stats, sessions, users, and roles in SQLite.
- Exposes protected backend APIs and live SSE for the optional Web UI.

## Plugins

Plugins are npm packages, including Brainstem's own (`@brainstem-dev/plugin-<name>`). `brainstem init` installs a default set into the plugin folder. After that, every plugin can be removed, pinned, updated or reinstalled with `brainstem plugins`, and third-party plugins install the same way.

| Inputs | Default | Destinations | Default |
|---|---|---|---|
| `http-health`: HTTP endpoint health | yes | `log-decisions`: decisions to stdout | yes |
| `tls-certificate`: certificate expiry | yes | `http-json`: POST to a webhook | yes |
| `github-issues`: new and changed issues | yes | `matrix`: a Matrix room | yes |
| `log-file`: new error lines in a log | yes | `opencode-runner`: start an opencode session | |
| `static-observations`: smoke tests and demos | yes | `agentos-runner`: small agent tasks in an agentOS VM | |
| `email-imap`: new email over IMAP | | | |

See [Plugins](docs/plugins.md) for installing, writing and publishing plugins ([`@brainstem-dev/sdk`](packages/sdk/README.md)).

## Requirements

- Node.js `>=24`
- npm

Brainstem uses Node's built-in SQLite support. Node may print an experimental SQLite warning depending on the Node build.

## Install from npm

```sh
npm install -g @brainstem-dev/brainstem
mkdir my-brainstem && cd my-brainstem
brainstem init                       # brainstem.config.mjs + the default plugins
brainstem plugins add email-imap     # optional plugins, when you need them
brainstem                            # run it (enable runtime.api in the config for the API)
brainstem --role web                 # the Web UI, in another terminal
```

## Quick start from source

```sh
git clone https://github.com/jurrebuunk/brainstem.git
cd brainstem
npm install
npm --prefix web install
cp brainstem.config.example.mjs brainstem.config.mjs
cp .env.example .env
```

Run the backend API and Web UI:

```sh
npm run api
WEB_BACKEND_URL=http://127.0.0.1:5174 npm run web
```

Open:

```text
http://127.0.0.1:5173
```

Create the first administrator in the onboarding flow. Then run the headless runtime in another terminal:

```sh
npm start
```

For a one-shot smoke test:

```sh
npm run start:once -- --all
```

## Recommended local config

Enable the backend API in `brainstem.config.mjs` so one runtime process owns telemetry and the API:

```js
export default {
  inputs: [
    {
      id: "api-health",
      module: "@brainstem-dev/plugin-http-health",
      input: "check",
      config: {
        name: "api",
        url: "https://example.com/health",
        timeoutMs: 10_000,
        expectedStatuses: [[200, 399]],
        failureThreshold: 3,
        recoveryThreshold: 2,
        minimumDecisionOnFailure: "dispatch"
      }
    }
  ],

  destinations: [
    {
      id: "log",
      module: "@brainstem-dev/plugin-log-decisions",
      destination: "default",
      decisions: ["queue", "dispatch", "escalate"],
      routes: "all",
      sources: "all",
      types: "all",
      config: { prefix: "brainstem" }
    }
  ],

  runtime: {
    api: {
      enabled: true,
      host: "127.0.0.1",
      port: 5174
    },

    // One database for records, checkpoints, plugin state, the job
    // queue, telemetry and auth. Or set BRAINSTEM_DATABASE_URL.
    database: {
      url: "sqlite:data/brainstem.sqlite"
    },

    records: {
      pruneAfterDays: 90
    }
  }
};
```

When `runtime.api.enabled` is true and `runtime.telemetry.url` is not set, Brainstem sends telemetry to its own backend API automatically.

## Docker

The published image contains the headless runtime, backend API entrypoint, and production Web UI server.

```sh
cp brainstem.config.example.mjs brainstem.config.mjs
cp .env.example .env
cp docker-compose.example.yml docker-compose.yml
docker compose up -d
```

Open:

```text
http://127.0.0.1:5173
```

Direct one-shot run:

```sh
docker run --rm \
  --env-file .env \
  -v "$PWD/brainstem.config.mjs:/app/brainstem.config.mjs:ro" \
  -v brainstem-data:/app/data \
  ghcr.io/jurrebuunk/brainstem:v2.0.0 \
  node brainstem.mjs --once
```

Verify the image:

```sh
docker manifest inspect ghcr.io/jurrebuunk/brainstem:v2.0.0
```

See [`docs/docker.md`](docs/docker.md).

## Kubernetes

The Helm chart runs Brainstem as one pod with SQLite (`mode: single`), or as a scaled-out cluster on Postgres (`mode: cluster`). The cluster has API, Web UI and core worker groups, KEDA autoscaling on queue depth, CloudNativePG, the model as an OCI image, network policies, a ServiceMonitor, alerts and a Grafana dashboard:

```sh
helm install brainstem oci://ghcr.io/jurrebuunk/charts/brainstem --set database.existingSecret=brainstem-db
```

To run the same processes on one machine, use `docker compose -f docker-compose.cluster.yml up -d`. See [`docs/kubernetes.md`](docs/kubernetes.md) and [`docs/observability.md`](docs/observability.md) (Prometheus metrics and OpenTelemetry traces).

## Package binaries

`@brainstem-dev/brainstem` installs two commands:

- `brainstem`: the runtime and every role (`--role all|core|api|web`), plus `init`, `plugins`, `migrate` and `config`;
- `brainstem-api`: the standalone backend API.

From a checkout, run `node brainstem.mjs` and `node brainstem-api.mjs`. The Docker image is the recommended install path for production deployments.

## Runtime commands

```sh
npm start              # run continuously
npm run start:once     # poll each input once and exit
npm run start:once:all # poll once and also print ignored decisions through log destinations
npm run api            # start backend API on http://127.0.0.1:5174
npm run web            # start Web UI on http://127.0.0.1:5173
npm run web:build      # build production Web UI assets
```

Direct usage:

```sh
node brainstem.mjs --config ./brainstem.config.mjs --once
node brainstem-api.mjs --config ./brainstem.config.mjs --port 5174
```

## Web UI and backend API

The Web UI is optional and presentation-only. Backend endpoints own all state:

```text
POST   /api/events       telemetry/output ingest
GET    /api/events       persisted event history
GET    /api/stream       live Server-Sent Events
GET    /api/stats        persistent counters and time series
GET    /api/config       read editable config
PUT    /api/config       syntax-check and write config
GET    /api/auth/status  setup/auth status
POST   /api/auth/setup   first administrator setup
POST   /api/auth/login   create session
GET    /api/auth/me      current user, roles, permissions, CSRF token
POST   /api/auth/logout  revoke session
GET    /api/users        list users
POST   /api/users        create user
PUT    /api/users/:id    update/enable/disable user
DELETE /api/users/:id    delete user
GET    /api/roles        list roles and permissions
POST   /api/roles        create role
PUT    /api/roles/:id    update role
DELETE /api/roles/:id    delete custom role
GET    /api/health       health check
```

Authentication and authorization:

- No default credentials.
- First-run setup creates the first Administrator.
- Passwords are hashed with the standard `argon2` npm package using Argon2id.
- Sessions are persistent SQLite records delivered with `HttpOnly`, `SameSite=Lax` cookies.
- State-changing requests require CSRF tokens.
- Built-in roles: Administrator, Operator, Viewer.
- Custom roles can be created/deleted; built-in roles are locked.
- The backend enforces permissions server-side. The UI only hides controls for convenience.
- Set `BRAINSTEM_COOKIE_SECURE=true` when serving over HTTPS.
- Set `BRAINSTEM_API_TOKEN` for machine telemetry ingestion if the API is reachable beyond localhost.

See [`docs/web-ui.md`](docs/web-ui.md) and [`docs/telemetry.md`](docs/telemetry.md).

## Durable state

Brainstem keeps all durable state in one database: decision records, input checkpoints, plugin state (such as Matrix notifications), telemetry, stats, users, roles, and sessions.

- Default: SQLite at `data/brainstem.sqlite`, no extra services needed.
- Cluster deployments: Postgres via `BRAINSTEM_DATABASE_URL=postgres://...` or `runtime.database.url`.
- Upgrading from 1.x: the old `data/web-stats.sqlite`, `data/checkpoints.json`, and `data/matrix-notifications.json` are imported automatically on first start and left untouched. `brainstem migrate import-v1` does the same by hand.

See [`docs/state.md`](docs/state.md) and [`docs/cli.md`](docs/cli.md).

Retention controls:

```text
WEB_EVENTS_PRUNE_AFTER_DAYS  event history age cap; default 14
WEB_EVENTS_MAX_ROWS          event history row cap; default 50000
STATS_PRUNE_AFTER_DAYS       time-series age cap; default 14
```

Set a value to `0` to disable that pruning mode.

## Secrets and environment

Put secrets in `.env`, your shell, Docker Compose, or an orchestrator secret store. Do not commit them in config.

Common variables:

```text
GITHUB_TOKEN                 GitHub input token
EMAIL_PASSWORD               IMAP password
MATRIX_ACCESS_TOKEN          Matrix destination token
BRAINSTEM_API                set 1/true to enable backend API from env
BRAINSTEM_API_HOST           backend API host
BRAINSTEM_API_PORT           backend API port
BRAINSTEM_API_DB             telemetry/auth SQLite path
BRAINSTEM_API_TOKEN          optional machine bearer token
BRAINSTEM_COOKIE_SECURE      true when served over HTTPS
WEB_BACKEND_URL              Web UI backend API URL
WEB_BACKEND_TOKEN            optional proxy-forwarded machine token
BRAINSTEM_CONFIG             editable config path
```

## Writing plugins

Input plugins emit observations:

```js
import { defineInputPlugin } from "@brainstem-dev/sdk";

export default defineInputPlugin({
  apiVersion: "brainstem.input/v1",
  name: "my-input",
  inputs: {
    default: {
      mode: "poll",
      async *poll(ctx) {
        yield ctx.observation({
          id: "example:1",
          source: { type: "example", name: "demo" },
          type: "status",
          state: "open",
          title: "Example observation",
          message: "Something happened"
        });
      }
    }
  }
});
```

Destination plugins receive routed decisions as a serializable `brainstem.output` envelope, one delivery per call, with an idempotency key that stays the same across retries:

```js
import { defineDestinationPlugin } from "@brainstem-dev/sdk";

export default defineDestinationPlugin({
  apiVersion: "brainstem.destination/v2",
  name: "my-destination",
  destinations: {
    default: {
      async handle(ctx, output) {
        console.log(ctx.idempotencyKey);
        console.dir(output.payload.decision, { depth: null });
      }
    }
  }
});
```

Failed deliveries are retried with backoff and end up on the Web UI's Deliveries page when they run out of attempts. See [`docs/delivery-pipeline.md`](docs/delivery-pipeline.md).

Docs:

- [`docs/input-plugins.md`](docs/input-plugins.md)
- [`docs/destination-adapters.md`](docs/destination-adapters.md)
- [`docs/delivery-pipeline.md`](docs/delivery-pipeline.md)
- [`docs/plugins.md`](docs/plugins.md)

## Project layout

```text
brainstem.mjs              headless runtime CLI
brainstem-api.mjs          standalone backend API CLI
src/core/                  decision engine and record stores
src/runtime/               plugin loading, routing, checkpoints, telemetry
src/queue/                 job transport, delivery log, job runner
src/backend/               backend HTTP API, telemetry, auth, stats, SSE, config
src/telemetry/             shared telemetry selectors and metric derivation
src/sdk/                   re-exports packages/sdk for the runtime
packages/sdk/              @brainstem-dev/sdk: the plugin API and test kit
plugins/<name>/            built-in plugins, each its own npm package (@brainstem-dev/plugin-<name>)
web/                       React Flow Web UI and static/proxy server
docs/                      user, plugin, and maintainer documentation
```

## Development

```sh
npm run check
npm test
npm run plugin:test
npm run web:build
npm pack --dry-run
```

Docs index: [`docs/README.md`](docs/README.md).

## Release

See [`docs/release.md`](docs/release.md).

## License

ISC
