# Brainstem Docs

Documentation is kept in the repository so it is versioned with the code.

## User docs

- [CLI](cli.md) — commands, config loading, and `.env` behavior.
- [Docker](docker.md) — run Brainstem with Docker or Docker Compose.
- [Configuration](configuration.md) — full config file structure and common examples.
- [Architecture](architecture.md) — how inputs, core, runtime, state, and destinations fit together.
- [State](state.md) — the database: records, checkpoints, plugin state, jobs and deliveries.
- [Delivery pipeline](delivery-pipeline.md) — durable decide/deliver jobs, retries, idempotency keys, dead jobs and redrive.
- [Cluster mode](cluster.md) — roles and queues, Postgres, input leases, hot config reload, drain, probes and the model image.
- [Kubernetes](kubernetes.md) — the Helm chart: single and cluster mode, worker groups, KEDA, CloudNativePG, the model image, network policies.
- [Observability](observability.md) — Prometheus metrics, alerts, the Grafana dashboard, OpenTelemetry traces and log correlation.
- [Upgrading from 1.x to 2.0](upgrade-2.0.md) — what changes, how to upgrade, moving to cluster mode, rolling back.
- [Operations runbook](runbook.md) — delivery guarantees, alerts and what to do about them, upgrades, capacity.
- [Load testing](load-testing.md) — pipeline throughput and how to size concurrency, cores and KEDA.
- [Web UI](web-ui.md) — React Flow live view, persisted stats, first-run auth, RBAC, users, roles, and the versioned config editor.
- [Runtime telemetry](telemetry.md) — structured events emitted by the runtime.

## Plugin docs

- [Plugins](plugins.md) — plugins as npm packages: installing (`brainstem plugins`), the built-ins, writing and publishing your own.
- [`@brainstem-dev/sdk`](../packages/sdk/README.md) — the plugin API and test kit.
- [Input plugin API](input-plugins.md) — how to write input plugins.
- [Destination adapter API](destination-adapters.md) — how to write destination plugins.
- [Migrating destination plugins to v2](plugin-v2-migration.md) — from `brainstem.destination/v1` to v2.

Built-in plugin pages:

- [GitHub Issues input](plugins/github-issues.md)
- [Email IMAP input](email-imap.md)
- [HTTP Health input](http-health.md)
- [TLS Certificate input](tls-certificate.md)
- [Static Observations input](plugins/static-observations.md)
- [Log Decisions destination](plugins/log-decisions.md)
- [Matrix messages destination](matrix-destination.md)
- [HTTP JSON destination](plugins/http-json.md)
- [OpenCode Runner destination](plugins/opencode-runner.md)
- [agentOS Runner destination](plugins/agentos-runner.md)
- [Log File input](plugins/log-file.md)

## Maintainer docs

- [Release checklist](release.md)
- [Brainstem 2.0 roadmap](roadmap-2.0.md) — scale-out architecture, phases, and decisions.
- [Web UI backlog](web-ui-backlog.md) — what the CLI can do and the Web UI can't yet, with proposals.
- [Architecture Decision Records](adr/README.md) — recorded architectural decisions and how to add one.
