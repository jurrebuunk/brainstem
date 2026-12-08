# Changelog

## 2.13.0 — 2026-12-08

- **Matrix input, `markRead`** ([Read receipts](docs/matrix-input.md#read-receipts)): marks what a poll fetched as read, so the sender sees in Element that Brainstem picked their message up instead of it staying unread until the agent answers. `true` or `"public"` sends a normal read receipt, `"private"` one that only the account's own clients see. Off by default. ([#62](https://github.com/jurrebuunk/brainstem/issues/62))
- **Input SDK, `ctx.checkpoint.afterCommit(fn)`** ([Input plugins](docs/input-plugins.md#checkpoints)): runs `fn` once the poll's observations and checkpoint are stored, never after a failed poll. Errors in it are logged and don't fail the poll.
- **Postgres: a connection lost mid-query no longer crashes the process.** A connection that dropped while in use (a failover or network blip during a query or transaction) raised an unhandled `error` event and took the core or API down; now only that query fails and is retried, and the pool reconnects. This made the chaos tests' failover scenario flaky.

## 2.12.2 — 2026-12-07

- **Flow page, easier to follow** ([Web UI](docs/web-ui.md)): a wire keeps moving for 1.5 s after its envelope lands, so hops that take milliseconds are still visible. A polling input or running destination row is tinted, gets an accent bar and a bold label, and pulses (unless reduced motion is on), not only its status dot.

## 2.12.1 — 2026-12-07

- **Flow page: wires show transfers, nodes show work** ([Web UI](docs/web-ui.md)): a wire moves only while an envelope is in flight on it, and stops when the next node receives it, not 30 s after the last activity. A destination running a long job is `running` with a quiet wire, and a node stops showing `running` as soon as its work finishes. The redirect wire exists only while a handoff is on its way to the core. Envelopes, retries, duplicates and refreshes are tracked one by one, so one arriving never clears its neighbour and a refresh draws what is live. The runtime sends three new telemetry events for this (`brainstem.core.received`, `brainstem.core.routed`, `brainstem.destination.skipped`) and emission ids on poll and handoff events; delivery itself is unchanged. ([#40](https://github.com/jurrebuunk/brainstem/issues/40))

## 2.12.0 — 2026-12-05

An agent chatting over Matrix knows which message you answer.

- **Matrix input, replies** ([Matrix Input](docs/matrix-input.md#emitted-observations)): a reply names the message it answers (not a thread's reply fallback), as `<sender> (replying to <them>: "<their text>"): <body>`, and `data.replyTo` has that message. Before, only its event id was kept, so an agent took the answer as one to the newest message.
- **Matrix input, `reactions`** ([Reactions](docs/matrix-input.md#reactions)): with `reactions: true`, an emoji reaction to one of the account's own messages is an observation (`<sender> reacted 👍 to <them>: "<their text>"`, type `message`), so a 👍 can answer the agent's question. Off by default.

## 2.11.1 — 2026-12-05

- **`brainstem init`** no longer installs the GitHub plugin by default for now: 2.11.0 asked npm for `@brainstem-dev/plugin-github-issues@2.11.0`, which isn't published, so `init` failed. The GitHub plugin returns to the defaults once `@brainstem-dev/plugin-github` is on npm ([#48](https://github.com/jurrebuunk/brainstem/issues/48)). The Docker image and the chart are unchanged.

## 2.11.0 — 2026-12-05

GitHub pull requests become observations, so an agent can review and merge them.

- **GitHub plugin, `@brainstem-dev/plugin-github`** ([GitHub](docs/plugins/github.md)): the GitHub issues plugin under a new name, with a second input. `@brainstem-dev/plugin-github-issues` still works as the same plugin; change `module` when convenient, nothing else changes.
  - **Input `pull_requests`** ([Pull requests](docs/plugins/github.md#pull-requests)): new and changed pull requests, of one repository or every repository of an owner. Type `pull_request`, state `open`, `closed` or `merged`, with the head and base branches. Drafts are skipped until they are marked ready (`drafts: true` includes them).
  - **`minimumDecision`:** a decision floor for every observation of the input, for both `issues` and `pull_requests`, e.g. `"dispatch"` to hand every new pull request to an agent.
  - **npm:** the Docker image and the chart include it. On npm, `@brainstem-dev/plugin-github` follows once its first version is published by hand, and `@brainstem-dev/plugin-github-issues` stays at 2.10.0 until then.

## 2.10.0 — 2026-12-05

- **GitHub issues input, `owner`** ([GitHub Issues](docs/plugins/github-issues.md#all-of-an-owners-repositories)): one input polls every repository of a user or organization, so a new repository is picked up without a config change. `exclude` skips repositories. Archived repositories, and ones with issues turned off, are skipped. A repository that appears later brings only issues opened since the last poll, and one that fails doesn't stop the others. `repo` works as before.

## 2.9.0 — 2026-12-04

Agents can decide what happens next, and hand work on to each other. Issues reach the kanban board once each, with titles that say where they come from.

- **GitHub issues input, `emit: "new"`** ([GitHub Issues](docs/plugins/github-issues.md)): each issue is emitted once, when it first appears. Later comments, label changes, closing or reopening don't emit it again, so they don't start the work a second time. The default, `"changes"`, works as before.
- **Hermes destination, `queue.title`** ([Hermes](docs/plugins/hermes.md)): a template for the kanban card title, with dotted paths into the observation, such as `"{source.name}#{data.number}: {title}"`. Without it the card takes the observation title, as before.
- **Hermes destination, `dispatch.handoff.decisions`** ([The agent chooses the decision](docs/plugins/hermes.md#the-agent-chooses-the-decision)): the agent's answer can start with `decision: dispatch` (or another listed decision), which the core applies to the handoff. For example, a triage agent decides whether a coding agent starts on an issue now or the issue is queued.
- **Hermes destination, handing on:** a reply handed to another agent's destination is forwarded as the original request plus "Notes from <agent>", in that agent's own session. Before, it was treated as a re-prompt in the first agent's session.
- **Hermes destination, `prompt.title`:** puts the observation title above its message in the prompt, so an agent sees an issue's title as well as its body.

## 2.8.0 — 2026-12-04

Agents can answer in Matrix with a reaction instead of a message. The agent chooses, and the core routes its choice.

- **Hermes destination:**
  - **Reaction type:** an answer of exactly one emoji is handed back as `agent_reaction` (`dispatch.handoff.reactionType`), any other answer as `agent_reply`. `data.hermes.reaction` holds the emoji.
  - **`prompt.system`:** instructions added to the agent's system prompt for every run (Hermes `instructions`), for example how its answer is delivered.
- **Matrix `message` destination, option `as`:**
  - `"reaction"` reacts with the emoji to the message being answered (`m.reaction`). A reaction that is already there counts as sent.
  - `"message"` always posts.
  - `"auto"` (default) reacts only when the text is exactly one emoji and there is a message to react to.

## 2.7.0 — 2026-12-03

**Breaking:** the Matrix destination `room` is removed, together with its alert notifications: repeat suppression, recovery messages, notification state and the 1.x state file import. Use `message`. To upgrade, change `destination: "room"` to `"message"`, and remove `notify`, `message`, `threading` and `template` from its config ([Matrix Messages](docs/matrix-destination.md#upgrading-from-the-room-destination)).

- **Matrix `message` destination** ([Matrix Messages](docs/matrix-destination.md)): posts chat messages.
  - **Replies:** when the observation came from a Matrix message, the post answers it (`m.in_reply_to`), in its thread if it had one. An agent's reply handed back by the Hermes destination answers the message it was asked in.
  - **Other observations:** they go to `config.roomId`.
  - **Formatting:** Markdown is rendered as HTML for Matrix clients, with plain text as the fallback.
  - **Text:** `text` picks what to post: an agent's reply, the observation message, or a field.
  - **No duplicates:** the delivery's idempotency key is the transaction id, so retries don't post twice.

## 2.6.0 — 2026-12-03

- **Hermes destination** ([Hermes](docs/plugins/hermes.md)): `@brainstem-dev/plugin-hermes` sends decisions to a Hermes agent.
  - `queue` becomes a kanban task, through a kanban intake next to the agent, or by asking the agent.
  - `dispatch` and `escalate` become a run in the agent's session for that input, watched until it's done.
  - Sessions rotate daily at a local time or after `maxTurns`. Runs in one session take turns.
  - A run survives lost leases and restarts: a retried delivery resumes watching it.
  - The reply can go back to the core as an `agent_reply` observation, and a reply sent back becomes a re-prompt in the same session.
  - The package is in the Docker image and the chart. It stays off npm (`private`) until its first version is published by hand ([release.md](docs/release.md#a-new-package-a-new-plugin)).
- `scripts/npm-publish.mjs` skips private packages.

## 2.5.0 — 2026-12-03

- **Decision profiles** ([Decision profiles](docs/configuration.md#decision-profiles)): `profiles` holds named sets of policy and questions, and an input or destination entry picks one with `profile`. A profile overrides policy sections and questions one by one over the top-level `policy` and `laya`. Observations from that input, or handed back by that destination, are decided with it. Decisions carry `profile`, each profile has its own decision cache, and an unknown `profile` fails config validation. Without profiles nothing changes.
- **Matrix input:** `minimumDecision` also takes `{ decision, except }`. Messages that are only one of the `except` phrases ("ok", "thanks"; case, punctuation and emoji ignored) get no floor. Together with a profile whose thresholds are above 1, this dispatches every chat message except bare acknowledgements ([Matrix Input](docs/matrix-input.md#deciding-on-chat-messages)).

## 2.4.0 — 2026-12-03

Matrix as input, and a Flow page with one node per plugin.

Upgrading:

- No migrations and no config changes. The Matrix destination keeps working as before; the input is a new entry point of the same package.

Changes:

- **Matrix input** ([Matrix Input](docs/matrix-input.md)): `@brainstem-dev/plugin-matrix/input`, input `messages`, reads Matrix rooms (ids or aliases) and direct messages (`dms`: user ids or `true`) and emits one observation per new message. Options: sender filters (`senders.allow` / `senders.deny`, with `*` wildcards; the account's own messages are skipped), earlier messages as context (`context.messages`), either for the decision (`mode: "decision"`) or only for destinations in `facts.context` (`mode: "output"`), `minimumDecision`, and paging limits. End-to-end encrypted rooms are not supported yet (#34).
- **Flow page** ([Web UI](docs/web-ui.md)): one node per plugin, with a row per configured input or destination (status dot, last activity, `Dead`/`Retrying` badges) and its own wire to the core pool. Rows and the core open the inspector, which now updates live while open, and selecting a row highlights its wire. Destinations that hand observations back to the core get a lasting redirect wire along a lane under the graph, animated while a handoff happens, instead of the transient "handing off" pill.

## 2.3.0 — 2026-12-01

Remote Laya: cores can ask a Laya endpoint instead of running the model, and decide exactly the same. A remote core downloads and loads no model, so it is stateless, small and starts in seconds.

Upgrading:

- No migrations. Nothing changes until `runtime.laya.remote.url` (or `BRAINSTEM_LAYA_URL`, or the chart's `laya.remote.url`) is set: Laya keeps running in the process as before, and existing decision caches stay valid.

Changes:

- **Remote Laya** ([Local or remote Laya](docs/configuration.md#local-or-remote-laya)): `runtime.laya.remote` (`url`, `api`, `model`, `apiKeyEnv`, `timeoutMs`, `concurrency`), overridden by `BRAINSTEM_LAYA_URL`, `_API`, `_MODEL`, `_API_KEY`, `_TIMEOUT_MS` and `_CONCURRENCY`. Two APIs: `decisions` (default), the Bifrost gateway's `POST /v1/decisions`, and `systemone`, Jev / laya-serve's `POST /v1/systemone`. The API key comes only from the environment and is sent as a bearer token. Answers are normalized to Laya's own shape and checked against the questions asked; requests time out after 10 minutes by default and up to `concurrency` (4) evaluations run in parallel. The decision cache key includes the remote URL, API and model, and a config reload that changes them reconnects.
- **Helm chart:** `laya.remote.*` (`url`, `api`, `model`, `existingSecret`/`secretKey` for the key, `timeoutMs`, `concurrency`). With it, decide cores and the single pod mount no model image, run no copy init container and get `resourcesWithoutModel` (`single.resourcesWithoutModel` is new).
- **Helm chart fixes:** the config import is a regular Job instead of a post-install hook, so `helm install --wait` no longer deadlocks waiting for cores that need the imported config; `models.mount: imageVolume` mounts the image's `/models` subdirectory instead of its whole filesystem.

## 2.2.0 — 2026-12-01

Single sign-on through OpenID Connect, and a Web UI on the flatwork-saas design system.

Upgrading:

- Migration `0006_oidc` adds `auth_users.oidc_issuer`/`oidc_subject`, `auth_sessions.id_token` and `auth_oidc_states`. `brainstem migrate` (or the chart's migrate job) applies it; `role all` and the standalone API migrate on start as before.
- Nothing changes until SSO is configured: password sign-in, first-run setup and existing accounts work as in 2.1.

Changes:

- **Single sign-on (OIDC):** sign in with Keycloak or another OpenID provider ([Web UI: Single sign-on](docs/web-ui.md#single-sign-on-openid-connect)). The API is a confidential client (code flow, PKCE, state and nonce in the database) and verifies the ID token itself. One claim (`rolesClaim`, default `roles`) is mapped to Brainstem roles (`roleMapping`): that is how Keycloak groups and client roles grant access. Accounts are created on first sign-in, their roles are synced on every sign-in, and signing out also ends the provider session. `localLogin: false` makes SSO the only way in. Configure it under `runtime.api.oidc` or with `BRAINSTEM_OIDC_*`.
- **Helm chart:** `auth.oidc` (client secret from an existing Secret, the redirect URI from the ingress host unless set, API egress to the provider under `networkPolicy`).
- **Web UI restyle:** the Web UI uses [flatwork-saas](https://github.com/jurrebuunk/flatwork-ui) (`@flatwork-ui/react`): Geist and IBM Plex Mono, Material Symbols Rounded, flatwork's colours, 1px borders instead of shadows, and its buttons, fields, badges, tables and alerts. Brainstem's pink stays the accent, muted to match. The config editor and the flow graph follow the light/dark switch live.
- The Web UI's `/api` proxy passes redirects to the browser instead of following them.
- Security: the image applies Debian security updates at build (libpam, zstd, zlib), and `cross-spawn` is 7.1.2.

## 2.1.1 — 2026-11-03

The first release published to npm by CI, through npm trusted publishing and with provenance. 2.1.0 was published by hand to create the packages. Nothing changes for users.

- The npm workflow publishes through OIDC only; no npm token is stored.
- `scripts/npm-publish.mjs` is attached to the terminal, so a manual publish can answer npm's 2FA prompt.
- The [release checklist](docs/release.md) covers trusted publishing and how a new plugin package gets its first version.

## 2.1.0 — 2026-11-03

Brainstem on npm, with plugins as npm packages. The app installs with `npm install -g @brainstem-dev/brainstem`. Every plugin, the built-ins included, is its own package that can be installed, pinned, updated and removed, and third-party plugins work the same way. See [Plugins](docs/plugins.md) and [ADR-0010](docs/adr/0010-plugins-as-npm-packages.md).

Upgrading:

- Nothing to change for existing installs. Configs with paths (`./plugins/matrix/index.mjs`) keep working, Docker images contain every built-in plugin as before, and no migrations run.
- The npm package is `@brainstem-dev/brainstem` (the `@jurrebuunk/brainstem` name was never published).
- The app's npm package no longer contains the plugins. After `npm install -g @brainstem-dev/brainstem`, run `brainstem init` to install them.

Changes:

- **Plugins are npm packages:** `@brainstem-dev/plugin-<name>` for each of the 11 built-ins, each with its own dependencies. IMAP libraries now come only with email-imap, and the agentOS runtime only with agentos-runner.
- **`brainstem init`** creates `brainstem.config.mjs` and the plugin folder, then installs the default plugins. These are http-health, tls-certificate, github-issues, log-file, static-observations, http-json, log-decisions and matrix.
- **`brainstem plugins list|add|remove|update`** manages the plugin folder (`--plugins-dir`, `BRAINSTEM_PLUGINS_DIR`, default `./brainstem-plugins`) with npm. It takes any npm spec, and built-ins can be given by short name (`brainstem plugins add email-imap`). Installed packages are checked to load as plugins, and rolled back when they don't.
- **The config names plugins by package** (`module: "@brainstem-dev/plugin-matrix"`). The loader looks in the plugin folder, next to the working directory, then next to Brainstem, and honours `exports`/`main`. Local files and the built-ins' old paths still work. A missing package's error says how to install it.
- **`@brainstem-dev/sdk`** is the plugin API as its own package with no dependencies: defining and validating plugins, `createObservation`, contexts and plugin state. Its test kit (`@brainstem-dev/sdk/testing`: `runInput`, `runDestination`, `createTestOutput`) runs a plugin the way the runtime does.
- **Publishing:** the `npm` workflow publishes all packages from the release tag with provenance, through npm trusted publishing after the first release (`scripts/npm-publish.mjs`, [release checklist](docs/release.md)).
- **CI** runs a packaging smoke test (`scripts/npm-smoke.mjs`). It publishes every package to a throwaway local registry, installs the app globally, runs `brainstem init`, removes and adds plugins, polls, and serves the Web UI.
- The npm package includes the prebuilt Web UI (`brainstem --role web`).
- email-imap: `mailparser` 3.14, which fixes the `nodemailer` advisories. `npm audit` reports no vulnerabilities in runtime dependencies.

## 2.0.0 — 2026-11-03

Brainstem 2.0: a scale-out architecture that keeps the single-node setup first-class. It covers one database for all state, a durable decide/deliver pipeline, multi-core operation on Postgres, and the Helm chart, metrics and tracing. It also adds hardening (roadmap Phase 5): chaos and load tests, fixes they found, and the upgrade guide, ops runbook and plugin migration guide.

**Coming from 1.x? Read [Upgrading from 1.x to 2.0](docs/upgrade-2.0.md).** The release candidates below list every change since 1.4.0.

Upgrading from 2.0.0-rc.1:

- No migrations.
- `runtime.cores.heartbeatMs` defaults to 5 s (was 10 s), so a core that disappears counts as lost after 15 s instead of 30 s.

Changes since 2.0.0-rc.1:

- **Chaos tests** (`npm run test:chaos`, in CI) run real core processes on Postgres, each behind a TCP proxy. The scenarios kill a core mid-poll and mid-delivery, freeze one past its lease (a GC pause), fail over Postgres for every core, and partition one core from the database. Every scenario checks that no observation is lost, none is emitted twice (lease fencing), and effects repeat only inside the documented at-least-once window, always under the same idempotency key.
- **Fix: a Postgres restart or failover crashed every Brainstem process.** An idle connection dropped by the server emitted an unhandled pool `error`. Processes now stay up and reconnect.
- **Fix: a network partition could hang queries for many minutes** on dead connections. The pool has a 10 s connect timeout, a 30 s client-side query timeout and TCP keepalive (`runtime.database.pool.connectionTimeoutMillis`, `queryTimeoutMs`, `idleTimeoutMillis`). The LISTEN connection gets keepalive and is pinged every 15 s; when a ping fails it reconnects and resyncs.
- **Faster failover:** the heartbeat drops to 5 s, and runners scan for stalled jobs at least every 5 s instead of every half lease (30 s). A crashed core's jobs and input leases move on within about 20 s instead of up to a minute.
- **Load test:** `npm run test:load` (`scripts/load-test.mjs`) measures pipeline throughput and latency over core counts and concurrency. Results and sizing advice are in [Load testing](docs/load-testing.md).
- **Docs:**
  - [upgrade guide 1.x → 2.0](docs/upgrade-2.0.md)
  - [operations runbook](docs/runbook.md): guarantees, alerts and what to do, upgrades, capacity
  - [plugin v2 migration guide](docs/plugin-v2-migration.md)
  - [load testing](docs/load-testing.md)
- **Topology fix:** the Web UI shows plugin names for inputs again when cores run different queues. Inputs come from the cores that poll them, destinations from the cores that run them.
- **Web UI fix:** on the Deliveries page, a dead job's key sits on its own line below the job number.
- New README screenshots: the flow with the core pool, the core overview, deliveries, versioned config, stats, users and roles.

## 2.0.0-rc.1 — 2026-11-03

Kubernetes and operations (roadmap Phase 4): a Helm chart for single-node and cluster deployments, Prometheus metrics, OpenTelemetry traces across cores, a Compose file for cluster mode, and signed multi-arch images. See [Kubernetes](docs/kubernetes.md) and [Observability](docs/observability.md).

Upgrading:

- No migrations. `GET /metrics` is on by default on the API port and the core health port. Keep it off public ingresses, set `BRAINSTEM_METRICS_TOKEN`, or turn it off with `BRAINSTEM_METRICS=false`.
- Job payloads gain an optional `trace` (W3C `traceparent`) when tracing is on. Older cores ignore it.

Changes:

- **Helm chart** (`charts/brainstem`, published as `oci://ghcr.io/<owner>/charts/brainstem` on release):
  - modes: `mode: single` (one `role all` pod, SQLite on a kept PVC or Postgres) and `mode: cluster` (api, web and core worker groups from `cores.groups`, each running chosen stages);
  - autoscaling: KEDA `ScaledObject`s on due jobs and oldest-job age (PostgreSQL or Prometheus trigger), an HPA for the API and poll-only groups;
  - database: CloudNativePG `Cluster` or an external Postgres;
  - migrations as a pre-install/pre-upgrade hook (a regular Job with CloudNativePG), config seeded with `config import --if-empty`;
  - the model mounted from the `brainstem-models` image (init container or image volume);
  - availability and security: PDBs, topology spread, preStop + drain, default-deny NetworkPolicies, non-root read-only pods without service account tokens;
  - monitoring and access: ServiceMonitor, PrometheusRule alerts (no healthy core, API down, queue backlog, delivery failures, dead jobs, overdue inputs, event-loop lag), a Grafana dashboard ConfigMap, ingress with SSE-friendly defaults;
  - safety nets: `values.schema.json`, and a `helm test` smoke test.
- **Prometheus metrics** on `GET /metrics`:
  - per core: polls, poll duration, observations, lease lag, decisions, job duration and failures, deliveries by destination and outcome, in-flight jobs;
  - cluster-wide from the API: queue depth, delayed, running and dead jobs, oldest-job age, cores per status and queue, input states and schedule lag, the delivery log;
  - process metrics, including event-loop lag.

  An in-house registry, no dependencies ([ADR-0009](docs/adr/0009-in-house-metrics-and-tracing.md)).
- **OpenTelemetry tracing:** `poll → decide → deliver` spans form one trace per envelope across cores, continued through `traceparent` stored in job payloads (handoffs included). Spans are exported as OTLP/HTTP JSON, configured by the standard `OTEL_*` variables; off without an endpoint. JSON log lines inside a span carry `trace_id`/`span_id`. Destinations get `ctx.traceparent`, and `http-json` forwards it as a `traceparent` header.
- **`docker-compose.cluster.yml`:** Postgres, migrate + config seed, the model volume, API, Web UI and one core per stage. `--profile observability` adds Prometheus and Jaeger.
- **CI:**
  - chart: `helm lint`, helm-unittest, `ct lint`, kubeconform against several Kubernetes versions with CRD schemas, and `ct install` on kind with CloudNativePG and KEDA;
  - images: multi-arch (amd64, arm64), cosign keyless signatures, SBOM and provenance, and Trivy scans (pull requests fail on fixable critical and high findings).
- `brainstem config import --if-empty` seeds the config store only while it is empty.
- `BRAINSTEM_SCHEMA_WAIT_MS`: core and API processes wait for migrations (or the database) instead of exiting.
- `BRAINSTEM_TELEMETRY_URL` / `BRAINSTEM_TELEMETRY_TOKEN`: cores without a config file send telemetry to the API.
- The Dockerfile builds the Web UI once on the build platform, and installs native dependencies per target platform.
- The runtime image no longer contains npm, npx, corepack or yarn. Brainstem doesn't use them, and they carried known vulnerabilities in their bundled dependencies.

## 2.0.0-beta.1 — 2026-11-03

Multi-core (roadmap Phase 3). Brainstem runs as several processes on one Postgres database: input polling, decisions and deliveries are shared across cores, a lost core loses nothing, and config is versioned data that every core hot-reloads. Single-node mode (`--role all`, SQLite) works as before. See [Cluster mode](docs/cluster.md).

Upgrading (breaking):

- **The API no longer writes or executes the config file.** `PUT /api/config` returns 409 with `configSource: file` (the default), and the Web UI shows the file read-only. To edit config in the UI, run `brainstem config import` and set `BRAINSTEM_CONFIG_SOURCE=database`. Mount the config file read-only.
- Inputs are scheduled by leases in the database when the pipeline uses the database transport (the default). The schedule survives restarts, so a restart no longer polls every input immediately; it polls when the input is next due. Set `runtime.inputs.scheduling: "timer"` for the 1.x behavior.
- `--role core` and `--role api` never migrate. Run `brainstem migrate` once per upgrade, or set `BRAINSTEM_MIGRATE=true`. `--role all` (the default) and `brainstem-api.mjs` still migrate on start.
- `GET /api/pipeline` reports `transport: "postgres"` on Postgres.
- Migration `0005_cluster` adds `inputs`, `config_versions`, `active_config` and `cores.config_version`.

Changes:

- **Roles and queues:** `brainstem --role all|core|api|web` and `--queues poll,decide,deliver` (`BRAINSTEM_ROLE`, `BRAINSTEM_QUEUES`). Only `decide` cores load the Laya model. Cores register their role, queues and config version.
- **Postgres cluster driver:** `LISTEN/NOTIFY` wakeups for jobs, inputs, config and telemetry (`src/db/notifier.mjs`); claims keep `FOR UPDATE SKIP LOCKED`. `runtime.queue.transport: "postgres"` requires Postgres.
- **Lease-based input scheduling with fencing epochs:** each input is polled by one core at a time, and its checkpoint commit is refused once another core holds the lease. Leases of stopped or lost cores are taken over at once. Inputs get `ctx.lease`. `GET /api/inputs` shows the schedule and lease owners.
- **Advisory-lock singletons** for delivery-log pruning and API maintenance (`src/db/locks.mjs`). New `inputs.prune` maintenance task.
- **Laya worker pool:** `runtime.laya.workers` / `BRAINSTEM_LAYA_WORKERS` / `--decide-concurrency` evaluates observations in parallel in worker threads, off the event loop. `BRAINSTEM_LAYA_MODEL_DIR` uses a mounted model. The model is published as the `brainstem-models` OCI image (`Dockerfile.models`, CI).
- **Config as versioned data:** `config_versions` validated against a JSON Schema (`GET /api/config/schema`); saves guarded by `If-Match`; rollback by activating an older version; `brainstem config import|export|list|show|activate|validate`. Cores reload the active version without a restart and keep the previous one when a new one fails to load.
- **SSE across API replicas:** telemetry is announced by id and streamed by every replica. Events carry ids, and reconnecting clients resume from `Last-Event-ID` on any replica.
- **Graceful drain on SIGTERM:** readiness fails, claiming stops, in-flight polls and jobs finish (`runtime.shutdown.timeoutMs`, `--drain-timeout`), and leases are released. The API ends SSE streams and closes.
- **Probes on every role:** `/livez`, `/readyz` and `/startupz` (core: `--health-port`, default 8081; API: its own port).
- Web UI: versioned config editor with history and rollback; the Cores panel shows each core's config version.
- Topology merges cores that run different queues and is consistent when running cores share a config version.
- Failed input polls emit `brainstem.input.poll.failed` and count as input node errors.
- Jobs held by a core that stopped or missed 3 heartbeats are reclaimed at once, like its input leases, instead of after the job lease expires.
- The multi-core acceptance tests pass (no longer `todo`) on SQLite and Postgres, including killing a core mid-run.

## 1.4.0 — 2026-11-02

Small agent tasks and the groundwork for multi-core: a generic agentOS runner for cheap, bounded agent work, destinations that hand results back to the core, a log file input, telemetry and a core registry that identify cores and destinations, and a Web UI flow built on them.

Upgrading:

- Migrations `0003_cores` and `0004_node_stats` run automatically on start.
- The Docker image omits optional dependencies (the agentOS VM runtime). Build with `--build-arg INSTALL_OPTIONAL=true` to use `agentos-runner` in Docker.
- Handed-off observations no longer pretend to come from an input named `destination:<id>`: their `input` is empty and `origin` names the destination. Consumers of telemetry or output envelopes that relied on that input id should read `origin`.
- Web UI destination nodes show `delivered` instead of `outputs`. Per-node totals start counting from the upgrade; earlier history isn't backfilled.

Changes:

- Per-node totals: the API counts polls, observations, decisions, completed deliveries, handoffs, errors and the last event time per flow node in a new `stat_nodes` table (migration `0004_node_stats`) as telemetry arrives, and returns them as `nodes` in `GET /api/stats`. The Flow page shows these totals, so node counters no longer reset when events leave the 2000-event window. Destination nodes now show `delivered` (completed deliveries) instead of `outputs`, which only ever counted the HTTP JSON destination's output events.

- `agentos-runner` fails fast and clearly: a missing model API key is reported before a VM boots, and a sidecar that can't start (`EPIPE` and similar) becomes a permanent, readable error ("the agentOS sidecar could not start … on NixOS enable programs.nix-ld") instead of retried pipe errors. On NixOS, nix-ld is now the recommended setup; the real-VM test runs whenever nix-ld (or `AGENTOS_SIDECAR_BIN`) is available.
- Fix: `npm run check` now fails on syntax errors (it used `find -exec`, which ignored them) and also checks `brainstem-api.mjs` and the Web UI flow model.

- Web UI Flow page brought up to date with the runtime: structure from `/api/topology` (one node per configured id, so tasks of the same plugin are no longer merged), a core pool node and a Cores panel from the core registry, handoffs shown only while they happen (a short-lived "handing off" pill node linked to the destination) instead of fake `destination:<id>` input nodes, and an inspector that matches destinations by id and shows each decision's origin and core. Falls back to snapshot events against an older backend. The graph logic moved into a pure, unit-tested `web/src/flow/model.js`.

- Core registry and `GET /api/topology`: each runtime registers in a new `cores` table (migration `0003_cores`) with its role, queues, version and loaded topology, heartbeats every `runtime.cores.heartbeatMs` (default 10 s) and marks itself stopped on shutdown. Cores that miss 3 heartbeats are reported as `lost`, and rows unseen for 24 h are pruned. `/api/topology` serves the cores plus the inputs and destinations (with ids) from the freshest running core, and flags running cores that loaded different configs. The Web UI no longer has to derive structure from snapshot events.

- Telemetry identity fields for multi-core and handoffs: every event carries `coreId` (`runtime.coreId` / `BRAINSTEM_CORE_ID`, also the job worker id); decisions and output envelopes carry `origin` (`{ kind: "input", id }` or `{ kind: "destination", id, depth, lineage }`); the snapshot and destination plugin logs carry destination `id`s; a new `brainstem.destination.emitted` event marks each handoff. A handed-off observation no longer pretends to come from an input named `destination:<id>`. Its `input` is empty and `origin` names the destination. Jobs queued by the previous version are still understood.

- Destinations can hand observations back to the core with `ctx.emit(observation)`. They are enqueued in the same transaction that marks the delivery delivered, never routed back to a destination already in their chain, and limited by `runtime.handoff.maxDepth` (default 2) and `maxPerDelivery` (default 5).
- `agentos-runner` gains `handoff`: a successful run's report becomes an `agent_report` observation (with `facts.minimum_decision`) that Matrix or a bigger agent can pick up.
- New `log-file` input: watches a log file and emits new matching lines (default `ERROR|FATAL|CRITICAL|PANIC`) as one bounded observation per poll, with offset checkpoints and truncation/rotation handling.
- Fix: the agentOS prompt and docs used `observation.summary`, which doesn't exist; they now use `title`, `message` and `source.type`/`source.name`.

- New `agentos-runner` destination: runs a configured task in a [Rivet agentOS](https://rivet.dev/agent-os) VM for each matching decision. One plugin serves many tasks; each destination entry has its own filters, `command` (or agent `prompt`), network allowlist, read-only mounts, env, and host-side tools. Tools are validated, limited by `maxCalls`, can be `required`, and are replayed instead of repeated when a delivery is retried. `runOnce: "revision"` skips re-emitted observations by default. See `docs/plugins/agentos-runner.md`.
- `prompt` tasks run a host-side agent loop against any OpenAI-compatible endpoint (`model: { baseUrl, name, apiKeyEnv }`). The model gets `run_command` (inside the VM) plus the entry's tools. Every run is bounded by `limits` (turns, output tokens, commands, tool output size, prompt size, conversation size, request spacing), duplicate calls are refused, and a delivery that already talked to the model fails permanently instead of being retried (`maxAgentAttempts: 1`).
- `@rivet-dev/agentos-core` is an optional dependency. The Docker image omits optional dependencies unless built with `--build-arg INSTALL_OPTIONAL=true`.

## 1.3.0 — 2026-11-02

First release on the way to 2.0: one database for all state (SQLite or Postgres) and a durable decide/deliver pipeline. Includes the unreleased 2.0 Phase 0 and Phase 1 work. See "Behaviour changes" below before upgrading.

Brainstem 2.0 Phase 0 (safety net), see `docs/roadmap-2.0.md`:

- CI workflow running the syntax check, unit/integration tests, and acceptance tests on every PR and push to `main`.
- Tests for the runtime polling loop, shutdown and abort handling, poll-retry re-delivery (1.x behaviour), per-ID ordering and decision caching in the core, config saves, and the SSE stream.
- Multi-core acceptance harness (`npm run test:acceptance`) that runs several real core processes against shared state. The 2.0 cluster guarantees are tracked as `todo` tests until Phase 3.
- Architecture decision records for the 2.0 design in `docs/adr/`.

Brainstem 2.0 Phase 1 (storage abstraction):

- One database for all state, via Kysely: SQLite (default, `sqlite:data/brainstem.sqlite`) or Postgres (`BRAINSTEM_DATABASE_URL=postgres://...`). The runtime and the embedded API share one connection.
- Records, checkpoints, telemetry, stats, and auth stores are async and database-backed. Checkpoints are read from the database on every poll, with no per-process cache.
- New `ctx.state` plugin API for durable plugin state. The Matrix destination keeps its suppression state there, claiming a notification before sending so two processes can't both send it.
- Record writes check the expected revision (groundwork for multi-core).
- Safe first-admin creation under concurrent setup requests; login rate limiting stored in the database and keyed by client IP behind trusted proxies (`BRAINSTEM_TRUSTED_PROXIES`); retention pruning moved to a periodic maintenance job.
- `brainstem migrate`, `migrate status`, `migrate import-v1`, and `migrate copy` / `sqlite-to-pg` commands.
- 1.x state (`web-stats.sqlite`, `checkpoints.json`, `matrix-notifications.json`) is imported automatically on first start; legacy files are never modified.
- CI runs every storage test against both SQLite and Postgres 17.
- Behaviour change: with no `records`/`checkpoints` config, state now persists to the database (previously records were in memory and checkpoints in JSON). Explicit `memory`, `json`, and `sqlite` types still work.

Brainstem 2.0 Phase 2 (durable pipeline), see `docs/delivery-pipeline.md`:

- The runtime is split into `poll`, `decide` and `deliver` stages connected by jobs in the new `jobs` table. Each stage commits its outputs and the next stage's jobs in one transaction. Checkpoints advance in the same transaction that stores the polled observations.
- One deliver job per (decision, destination). A failing destination is retried on its own with exponential backoff and jitter (`runtime.queue.deliver.retry`, or `retry` per destination). It no longer re-triggers other destinations, the decision or the poll, and a slow destination no longer stalls polling.
- Jobs that run out of attempts become dead jobs. The new **Deliveries** page in the Web UI shows queue depth, the delivery log and dead jobs, with redrive and discard. API: `GET /api/pipeline`, `GET /api/jobs`, `GET /api/deliveries`, `POST /api/jobs/redrive`, `POST /api/jobs/discard`.
- Delivery log (`deliveries` table) keyed by an idempotency key, which is checked before sending. Delivered rows are pruned after `runtime.deliveries.pruneAfterDays` (14).
- Decide jobs are serialized per observation ID through the queue (`queue_key`), and record writes are compare-and-set on the revision.
- Jobs hold renewable leases. Jobs from crashed processes are reclaimed, and jobs interrupted by shutdown are handed back without using up an attempt.
- **Destination plugin SDK v2** (`brainstem.destination/v2`): `handle(ctx, output)` receives the serializable `brainstem.output` envelope, plus `ctx.idempotencyKey` and `ctx.attempt`. v1 destinations keep working through an adapter, which logs a deprecation warning, until 3.0.
- Built-in destinations are on v2:
  - `http-json` sends an `Idempotency-Key` header.
  - Matrix uses the key as `txnId`, replacing the random id per attempt.
  - opencode-runner resumes the session of a retried delivery instead of starting a new one.
  - log-decisions is migrated.
- Migration `0002_pipeline` adds the `jobs` and `deliveries` tables. `migrate copy` includes them.
- New telemetry: `brainstem.core.failed`. `brainstem.destination.failed` now carries `attempt`, `dead` and `retryInMs`. New metrics: `decisions.failed`, `decisions.dead` and `destinations.dead`.
- Behaviour changes:
  - `runtime.destinations.blockInputOnFailure` is ignored, with a warning.
  - A failing decision no longer holds back the input checkpoint. It stays queued and is retried.
  - `--once` runs every due job after polling, and exits non-zero if any poll or job failed.
  - Config callbacks of the built-in destinations (`notificationKey`, `titleForEvent`, `promptTemplate`) receive `output.payload`.
  - Give destinations an `id`: it is part of the idempotency key.

## 0.1.0

First stable release of Brainstem as a local-first headless decision runtime with a protected operations UI.

Includes:

- Persistent authentication with first-run administrator onboarding and no default credentials.
- Argon2id password hashing via the standard `argon2` npm package.
- SQLite-backed users, roles, sessions, CSRF tokens, telemetry, event history, and stats.
- Backend-enforced RBAC for events, SSE, stats, config, users, and roles.
- Built-in Administrator, Operator, and Viewer roles, plus custom role creation/deletion.
- User creation, disabling/enabling, deletion, and last-active-admin protections.
- Protected backend APIs and SSE with browser sessions; machine telemetry ingestion can still use `BRAINSTEM_API_TOKEN`.
- React first-run onboarding, login, settings, users, and roles UI.
- Web UI proxy fixes for multiple `Set-Cookie` headers.
- Updated Docker, README, docs, and screenshots for the non-alpha release.

## 0.1.0-alpha.5

Backend/Web UI decoupling and modularization release.

Includes:

- Backend API now owns telemetry ingestion, event history, stats, retention, SSE, and config management.
- Web UI is presentation-only and proxies `/api/*` to the backend via `WEB_BACKEND_URL`.
- Added standalone `brainstem-api.mjs` and `brainstem-api` binary.
- Runtime can start the backend API with `runtime.api.enabled` and automatically send telemetry to it.
- Added optional backend bearer-token auth via `BRAINSTEM_API_TOKEN` / `WEB_BACKEND_TOKEN`.
- Refactored shared telemetry selectors and metric derivation into `src/telemetry`.
- Further modularized runtime internals, Web server modules, node inspector code, and the opencode runner plugin.
- Fixed node inspector crashes for core and destination nodes.

## 0.1.0-alpha.4

Web UI node inspector and flow readability release.

Includes:

- Replaced the node click log table with a larger operational node inspector.
- Input nodes now group activity by poll with poll logs and emitted observation envelopes.
- Core nodes now show observation input envelopes alongside decision output envelopes.
- Destination nodes now show received decision/observation envelopes with destination-scoped logs and output envelopes.
- Tightened the inspector into a compact table-like layout with less duplicated metadata.
- Standardized application font-size and line-height CSS tokens for more readable UI sizing.
- Increased flow graph row spacing so stacked nodes no longer overlap.

## 0.1.0-alpha.3

Production-ready Web UI observability persistence.

Includes:

- Web UI now persists raw telemetry/output events in SQLite, so Flow/node logs survive Web UI restarts.
- `/api/events` now reads from the persisted event log and supports `limit`, `before`, `after`, `kind`, `level`, and `source` filters.
- Stats and event-log writes are committed together, keeping derived metrics aligned with stored telemetry.
- Event log retention is configurable with `WEB_EVENTS_PRUNE_AFTER_DAYS` and `WEB_EVENTS_MAX_ROWS`; either pruning mode can be disabled with `0`.
- Docker/Compose examples updated for the new release tag and event-log retention settings.

## 0.1.0-alpha.2

Docker and documentation production-template release.

Includes:

- Docker image now contains the production Web UI server and built static assets.
- Docker Compose template now runs separate runtime and Web UI containers.
- Docker docs updated with Compose service DNS, Web UI environment variables, image verification, and config-editor safety notes.
- README updated for current release and production-oriented deployment.

## 0.1.0-alpha.1

Release hardening for headless agent routing and the Web UI.

Includes:

- Source-side dedupe/checkpointing improvements for GitHub, HTTP health, and TLS inputs.
- Destination failures isolated from input checkpointing by default.
- HTTP JSON output destination and local Web UI event ingestion.
- Structured runtime telemetry and scoped plugin telemetry.
- React Flow Web UI with live flow, node logs, stats, and CodeMirror config editor.
- Persistent Web UI stats in SQLite.
- OpenCode runner destination using the OpenCode server API with output logging.
- Web server hardening for invalid JSON, request limits, atomic config saves, stats pruning, and safer static serving.
- Documentation updates for telemetry, Web UI, HTTP JSON, and OpenCode runner.

## 0.1.0-alpha.0

Initial alpha release.

Includes:

- Laya-backed Brainstem core decision engine.
- Polling input plugin runtime.
- Routed destination plugin runtime.
- Durable SQLite core record cache.
- Deferred input checkpoints.
- GitHub issues input plugin.
- HTTP health input plugin.
- Console logging destination plugin.
- Matrix room destination plugin.
- Local config and `.env` support.
