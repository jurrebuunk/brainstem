# Web UI

Brainstem includes an optional operations Web UI under `web/`.

The Web UI is intentionally separate from the headless runtime and backend API. It does not run the core, own plugin state, or access persistence directly. It calls backend API endpoints for event history, live SSE, stats, config management, authentication, users, and roles, then renders the operational interface.

![Brainstem Flow view](assets/brainstem-flow.png)

## Run

Install web dependencies once:

```sh
npm --prefix web install
```

Start the backend API, then the Web UI:

```sh
npm run api
WEB_BACKEND_URL=http://127.0.0.1:5174 npm run web
```

Open:

```text
http://127.0.0.1:5173
```

For a single runtime process that owns telemetry automatically, set `runtime.api.enabled: true` in `brainstem.config.mjs` and run `npm start`.

## What it shows

The UI renders a live graph:

```text
inputs → Brainstem Core → destinations
```

It shows:

- configured input nodes
- the core decision node
- configured destination nodes
- poll activity
- observations emitted by inputs
- core decisions
- destination running/completed/failed events
- output envelopes
- plugin logs emitted through `ctx.logger`

Click a row (an input or destination) or the core pool to open the node inspector. It groups activity by the operational unit that matters for that node: input nodes show polls with poll logs and emitted observation envelopes, the core shows observation-in/decision-out pairs, and destination nodes show received decision envelopes with destination-scoped logs and output envelopes.

The sidebar has these pages:

- **Flow** — live inputs → core → destinations graph in three columns.
  - **Plugin nodes**: one node per plugin, with a coloured header (inputs blue, destinations green) naming the plugin and how many entries it has, and one row per configured input or destination `id`, so two tasks of one plugin (for example two agentOS tasks) are two rows. Each row shows its status dot, its last activity and, for a destination, a `Dead` or `Retrying` badge, and has its own wire to the core. Selecting a row highlights its wire.
  - **Structure** comes from `GET /api/topology`. Against a backend without that endpoint, or without `runtime:read`, it falls back to the latest snapshot and the ids seen in events.
  - **Core pool**: the core node summarises the registered cores ("2 cores · 1 running · 1 lost") and turns `degraded` or `offline` when cores are lost or none run. The **Cores** panel (top right) lists each core with its status, last heartbeat, version, role and queues. Once there are several cores, input nodes show which core polled them last.
  - **Wires show transfers, nodes show work.** A configured wire is a quiet connector; it moves only while an envelope is in flight on it: from the input's poll until a core takes it off the queue, and from the core's routing until the destination receives the delivery. A destination that runs for an hour after receiving its delivery is `running` for that hour with a quiet wire. Status dots follow the worker lifecycle only (an input `polling`, the core `deciding`, a destination `running`); open work that is very old, or sits on a core no longer running, shows as `stale` (hollow dot) rather than running. A transfer sent more than 10 minutes ago and never received is drawn faint and still instead of moving. Each envelope and attempt is tracked on its own, so a second envelope on the same wire keeps it moving after the first arrives, and a retry is a new transfer. The same rules fold the replayed history on a refresh, so the page draws what is live and never replays old animations. Against runtimes without transfer telemetry a hop shows a short pulse when it happens instead.
  - **Redirects**: while a destination's handed-back observations (`ctx.emit`, for example an agent's report) are on their way to the core, a dashed pink wire runs from its row, along the **redirect lane** under the graph, into the bottom of the core ("re-decide"), labelled "<destination> → Core pool". The wire goes once the core receives them; past handoffs stay in the destination's `handoffs` count. Handed-off observations are never drawn as inputs, and events from older runtimes (a handoff recorded as input `destination:<id>`) show the same way.
  - **Inspector**: destinations match their events by id. Core decisions show the observation's origin (an input, or "handoff from log-triage (depth 1)") and the core that decided it.
  - **Node counters** (polls, outputs, decisions, delivered, errors, handoffs, last seen) are totals counted in the database (`GET /api/stats` → `nodes`), so they cover more than the event window. Without `stats:read`, or against an older backend, they count the events the Web UI holds. Live activity and animation always come from the event stream.
- **Stats** — persisted counters, KPI cards, filterable metric tables, and interactive uPlot time-series charts with range controls, live pause, hover values, and drag-to-zoom.
- **Deliveries** — the [delivery pipeline](delivery-pipeline.md): decide and deliver queue depth, the delivery log filtered by status, and dead jobs. Users with `runtime:control` can redrive or discard dead jobs. Needs `runtime:read`.
- **Settings** — subtabs for:
  - **Appearance** — choose dark, light, or system theme.
  - **Config** — the config file read-only, or, with `configSource: "database"`, an editor for the active version with its history and rollback (see [Configuration](#configuration)).
  - **Users** — create users, assign roles, enable/disable accounts, and delete users.
  - **Roles** — create and delete custom roles; built-in roles are locked.

Click the core pool node for an overview of every core (status, queues, config version, last heartbeat and its decided, delivered and polled counts). Pick a core to filter the inspector to its work:

![Brainstem core pool overview](assets/brainstem-cores.png)

![Brainstem Deliveries page](assets/brainstem-deliveries.png)

![Brainstem Stats view](assets/brainstem-stats.png)

![Brainstem Users settings](assets/brainstem-users.png)

## Connection model

The backend API owns telemetry ingestion, persistence, statistics, SSE, and config management. The Web UI proxies `/api/*` to `WEB_BACKEND_URL` and is otherwise static presentation.

Backend API config:

```js
runtime: {
  api: {
    enabled: true,
    host: "127.0.0.1",
    port: 5174
  }
}
```

The backend API exposes:

```text
POST /api/events       ingest telemetry and output events
GET  /api/events       persisted recent event log, newest-limited and returned oldest-first
GET  /api/stream       live Server-Sent Events stream for browsers
GET  /api/stats        persistent derived stats: counters, time series and per-node totals (nodes)
GET  /api/config       read brainstem.config.mjs
PUT  /api/config       syntax-check and write brainstem.config.mjs
GET  /api/auth/status  setup/auth status
POST /api/auth/setup   create the initial administrator; no default credentials exist
POST /api/auth/login   create a persistent session
GET  /api/auth/me      current user, roles, permissions, and CSRF token
POST /api/auth/logout  revoke the current session (and return the provider's sign-out URL for SSO sessions)
GET  /api/auth/oidc/login     single sign-on: redirect to the identity provider (?returnTo=/path)
GET  /api/auth/oidc/callback  single sign-on: the provider's redirect back; starts the session
GET  /api/users        user management
POST /api/users        create user
PUT  /api/users/:id    update/enable/disable user
DELETE /api/users/:id  delete user
GET  /api/roles        role and permission list
POST /api/roles        create role
PUT  /api/roles/:id    update role
DELETE /api/roles/:id  delete custom role
GET  /api/topology     registered cores (running/lost/stopped) and the inputs/destinations they loaded
GET  /api/pipeline     job queue and delivery log counts
GET  /api/jobs         pipeline jobs (?state=ready|running|dead&queue=decide|deliver)
GET  /api/deliveries   delivery log (?status=pending|failed|delivered|dead|discarded)
POST /api/jobs/redrive re-queue dead jobs: { "ids": [...] }
POST /api/jobs/discard drop dead jobs: { "ids": [...] }
GET  /api/health       health check
```

The backend persists raw telemetry/output events and derived stats in the same database as the runtime (`runtime.database`, or `BRAINSTEM_DATABASE_URL`; see [State](state.md)). The 1.x settings `runtime.api.telemetryDbPath` and `BRAINSTEM_API_DB` are no longer used; an old `data/web-stats.sqlite` is imported once on first start. On Web UI restart, the Flow page reloads recent events from the backend and continues with live updates from `/api/stream`.

### Topology

See [ADR-0008](adr/0008-core-registry-and-topology.md) for the reasoning.

`GET /api/topology` (permission `runtime:read`) describes the structure independently of which core sent the latest telemetry:

```js
{
  generatedAt: "2026-...",
  cores: [
    { id, role, queues, version, hostname, pid, status: "running" | "lost" | "stopped",
      heartbeatMs, startedAt, lastSeenAt, stoppedAt, topologyHash }
  ],
  source: { coreId, status, topologyHash },  // the core the topology below comes from
  consistent: true,                          // false when running cores loaded different configs
  inputs: [{ id, plugin, input, module, intervalMs }],
  destinations: [{ id, plugin, destination, module, decisions, routes, sources, types }]
}
```

The topology comes from the most recently seen running core, or the last core seen if none is running. Each runtime registers in the `cores` table when it starts, heartbeats every `runtime.cores.heartbeatMs` (default 5 s) and marks itself stopped on shutdown. A running core that misses 3 heartbeats is reported as `lost`. Cores not seen for 24 h are pruned by the API's maintenance task. With one runtime there is one core; with several (roadmap Phase 3) each adds a row.

Event log retention is controlled by `WEB_EVENTS_PRUNE_AFTER_DAYS` and `WEB_EVENTS_MAX_ROWS` (defaults: 14 days and 50,000 rows). Set either to `0` to disable that pruning mode. Old time-series rows are pruned after 14 days by default; override with `STATS_PRUNE_AFTER_DAYS` or set it to `0` to disable time-series pruning.

The backend config API writes atomically after `node --check` validation and creates a timestamped `.bak` file next to the config before replacement. Override the editable config path with `BRAINSTEM_CONFIG=/path/to/brainstem.config.mjs`. Request bodies are capped at 1 MiB by default; override with `MAX_BODY_BYTES`.

### Configuration

The Config page shows where the config comes from. With `configSource: "file"`, it shows the config file read-only: edit the file and restart. With `configSource: "database"`, it edits the active version as JSON. **Save version** stores and activates a new version: the save sends `If-Match`, so a concurrent change by someone else is reported instead of overwritten. The version list can open any version in the editor or activate it (rollback). Running cores reload the active version on their own. See [Configuration](configuration.md#versioned-config).

![Brainstem versioned config editor](assets/brainstem-config.png)

The live stream reconnects with `Last-Event-ID`, so behind several API replicas the browser resumes on any of them without missing events.

## Authentication and authorization

The first browser visit starts a guided first-run onboarding flow. It explains the security model, warns when setup is not running on localhost/HTTPS, requires a strong confirmed password, and creates the initial administrator. Brainstem ships no default credentials and the setup endpoint refuses to run again after an administrator exists.

![Brainstem first-run onboarding](assets/brainstem-onboarding.png)

Passwords are hashed with the audited `argon2` npm package using Argon2id. Sessions are persisted in SQLite, delivered with `HttpOnly` same-site cookies, and paired with CSRF tokens for state-changing requests. Set `BRAINSTEM_COOKIE_SECURE=true` when serving over HTTPS.

Built-in roles are **Administrator**, **Operator**, and **Viewer**. Custom roles can be created and deleted; built-in roles remain locked to keep a safe recovery path. Users can be disabled before deletion. Last-active-administrator protections prevent accidentally locking out the installation.

Backend routes enforce granular permissions server-side for event history/SSE, stats, config reads/writes, and user/role administration. The UI only hides controls for convenience; authorization does not depend on the frontend.

![Brainstem Roles settings](assets/brainstem-roles.png)

`BRAINSTEM_API_TOKEN` remains available for machine telemetry ingestion at `POST /api/events`. If set, runtime/web proxy calls can pass it through `WEB_BACKEND_TOKEN`, but browser reads and admin actions use authenticated sessions.

### Single sign-on (OpenID Connect)

People can sign in with an identity provider such as Keycloak, next to or instead of local passwords. The login page then shows **Sign in with &lt;label&gt;**.

How it works:

- The API is a confidential OpenID Connect client. It uses the authorization code flow with PKCE (S256), `state` and `nonce`. A sign-in in flight is kept in the database, so any API replica can finish it.
- The API exchanges the code itself and verifies the ID token: the signature against the provider's JWKS, plus `iss`, `aud`, `azp`, `exp`, `iat` and `nonce`. Access and refresh tokens are not kept. Brainstem starts its own session (the same cookies and CSRF as password sign-in).
- **Access comes from roles.** The values of one ID token claim (`rolesClaim`, default `roles`) are mapped to Brainstem roles by `roleMapping`. A person without a mapped value is refused with "Your account has no Brainstem role".
- The first sign-in creates the account. SSO accounts have no password and show an SSO badge under Settings → Users. Their roles are replaced on every sign-in, so the provider decides what they may do, and Brainstem refuses to edit them. An administrator can still disable or delete an SSO account.
- A taken username (a local account with the same name) gets a suffix (`jurre-2`). Accounts are linked by the provider's `iss` and `sub`, never by name.
- **Sign out** ends the Brainstem session and then the provider's (RP-initiated logout with `id_token_hint`).
- `localLogin: false` turns password sign-in off. The login page then only offers SSO, first-run setup is skipped and the first administrator signs in through SSO. Keep it on (the default) if you want a local break-glass administrator for when the provider is down.

Configure it under `runtime.api.oidc`, or with `BRAINSTEM_OIDC_*` environment variables for what the file leaves out:

```js
runtime: {
  api: {
    oidc: {
      issuer: "https://auth.example.com/realms/main",          // BRAINSTEM_OIDC_ISSUER
      clientId: "brainstem",                                    // BRAINSTEM_OIDC_CLIENT_ID
      clientSecretEnv: "BRAINSTEM_OIDC_CLIENT_SECRET",          // or clientSecret
      redirectUri: "https://brainstem.example.com/api/auth/oidc/callback", // BRAINSTEM_OIDC_REDIRECT_URI
      // postLogoutRedirectUri: default the app's root           // BRAINSTEM_OIDC_POST_LOGOUT_REDIRECT_URI
      // scopes: "openid profile email",                         // BRAINSTEM_OIDC_SCOPES
      rolesClaim: "roles",                                      // BRAINSTEM_OIDC_ROLES_CLAIM (dot path)
      // usernameClaim: "preferred_username",                    // BRAINSTEM_OIDC_USERNAME_CLAIM
      roleMapping: {                                            // BRAINSTEM_OIDC_ROLE_MAPPING
        "brainstem-admin": "Administrator",                     //   "a=Administrator,b=Viewer" or JSON
        "brainstem-operator": "Operator",
        "brainstem-viewer": "Viewer"
      },
      label: "SSO",                                             // BRAINSTEM_OIDC_LABEL
      localLogin: true                                          // BRAINSTEM_OIDC_LOCAL_LOGIN
    }
  }
}
```

SSO is on when `issuer` and `clientId` are set (`enabled: false` turns it off). The API refuses to start when the redirect URI, the client secret or the role mapping is missing. Mapped role names must exist: the built-in Administrator, Operator and Viewer, or a custom role. A name that doesn't exist is skipped and logged. `rolesClaim` is a dot path, so `groups` (group membership) or `resource_access.brainstem.roles` (Keycloak client roles in their default place) work too.

The redirect URI is the Web UI's address plus `/api/auth/oidc/callback`; the Web UI proxies it to the API like every `/api` path. Serve Brainstem over HTTPS with `BRAINSTEM_COOKIE_SECURE=true`.

#### Keycloak

One confidential client with client roles, granted to groups, and a mapper that puts the client roles in the ID token as `roles`. As a realm import (or keycloak-config-cli) fragment:

```yaml
groups:
  - name: admins
    clientRoles:
      brainstem: [brainstem-admin]
  - name: family
    clientRoles:
      brainstem: [brainstem-viewer]
roles:
  client:
    brainstem:
      - name: brainstem-admin
        description: Administrator in Brainstem
      - name: brainstem-operator
        description: Operator in Brainstem
      - name: brainstem-viewer
        description: Viewer in Brainstem
clients:
  - clientId: brainstem
    name: Brainstem
    protocol: openid-connect
    publicClient: false
    clientAuthenticatorType: client-secret
    secret: $(env:BRAINSTEM_CLIENT_SECRET)
    standardFlowEnabled: true
    directAccessGrantsEnabled: false
    rootUrl: https://brainstem.example.com
    redirectUris:
      - https://brainstem.example.com/api/auth/oidc/callback
    attributes:
      pkce.code.challenge.method: S256
      post.logout.redirect.uris: https://brainstem.example.com/
    defaultClientScopes: [basic, profile, email]
    protocolMappers:
      - name: roles
        protocol: openid-connect
        protocolMapper: oidc-usermodel-client-role-mapper
        config:
          usermodel.clientRoleMapping.clientId: brainstem
          claim.name: roles
          jsonType.label: String
          multivalued: "true"
          id.token.claim: "true"
          access.token.claim: "false"
          userinfo.token.claim: "false"
```

Brainstem then uses issuer `https://<keycloak>/realms/<realm>` and maps `brainstem-admin=Administrator,brainstem-operator=Operator,brainstem-viewer=Viewer`. To use group membership directly instead, add an `oidc-group-membership-mapper` with `claim.name: groups` and set `rolesClaim: groups` with group names as the mapping keys (`/admins` with `full.path: "true"`).

When sign-in fails, the login page says why (cancelled, expired, no role, disabled). The API log names the cause, for example a claim with no mapped value or an ID token that fails verification.

## HTTP JSON output

To emit destination output envelopes into the backend telemetry history, configure the HTTP JSON destination:

```js
destinations: [
  {
    module: "@brainstem-dev/plugin-http-json",
    destination: "default",
    decisions: "all",
    routes: "all",
    sources: "all",
    types: "all",
    config: {
      url: "http://127.0.0.1:5174/api/events"
    }
  }
]
```

## Plugin logs

Plugins can emit logs through `ctx.logger`:

```js
ctx.logger.info("github issues poll result", {
  fetched,
  emitted
});
```

Those logs are forwarded as `brainstem.plugin.log` telemetry and attached to the relevant input or destination node.
