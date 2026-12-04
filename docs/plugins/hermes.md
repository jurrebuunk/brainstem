# Hermes

Sends decisions to a [Hermes](https://hermes-agent.nousresearch.com) agent:

- **queue:** a task on the agent's kanban board, which the agent does at its own pace;
- **dispatch** and **escalate:** a run in the agent's session for that input, watched until it's done. The reply can go back to the core.

## Module

```js
"@brainstem-dev/plugin-hermes"
```

## Config

```js
destinations: [
  {
    id: "bitch",
    module: "@brainstem-dev/plugin-hermes",
    decisions: ["queue", "dispatch"],
    sources: ["matrix"],
    config: {
      url: "http://hermes.hermes-bitch.svc.cluster.local:8642",
      tokenEnv: "HERMES_BITCH_TOKEN",          // the agent's API_SERVER_KEY
      name: "bitch",

      queue: {
        intakeUrl: "http://hermes.hermes-bitch.svc.cluster.local:8650",
        intakeTokenEnv: "HERMES_BITCH_KANBAN_TOKEN",
        tenant: "brainstem"
      },

      dispatch: {
        timeoutMs: 30 * 60_000,
        handoff: { enabled: true }
      },

      session: {
        scope: "input",
        rotate: { at: "04:00", timeZone: "Europe/Amsterdam" },
        maxTurns: 40
      }
    }
  }
]
```

## Options

```js
url                 // the agent's API server (port 8642)
tokenEnv            // env var with the agent's API_SERVER_KEY (default HERMES_API_TOKEN)
token               // string or { env: "..." }
name                // agent name in observations (default: first label of the host)
model               // optional; the API server's default otherwise
requestTimeoutMs    // default 30000 per HTTP request

actions             // per decision: "kanban", "run" or "skip"
                    // default { ignore: "skip", queue: "kanban", dispatch: "run", escalate: "run" }

queue.via           // "intake" (default) or "agent"
queue.intakeUrl     // the kanban intake (via "intake")
queue.intakeTokenEnv
queue.tenant        // default "brainstem"
queue.assignee      // default: the intake's (the agent's own profile)
queue.priority      // default 0
queue.triage        // default false: tasks start in ready and the agent picks them up; true: in triage, until you move them to ready
queue.title         // optional card title template, e.g. "{source.name}#{data.number}: {title}" (dotted paths into the observation; default its title)
queue.skills        // optional list
queue.maxRuntimeSeconds

dispatch.timeoutMs        // default 30 minutes
dispatch.pollIntervalMs   // default 3000
dispatch.onTimeout        // "stop" (default) or "keep"
dispatch.handoff.enabled  // default false: send the reply back to the core
dispatch.handoff.type     // default "agent_reply"
dispatch.handoff.reactionType  // default "agent_reaction": the type when the
                               // answer is exactly one emoji; false to always use type
dispatch.handoff.minimumDecision
dispatch.handoff.maxReplyLength  // default 8000
dispatch.handoff.decisions  // optional, e.g. ["dispatch", "queue"]: the agent chooses the decision (see below)

session.scope       // "input" (default), "source" or "global"
session.rotate      // { at: "HH:MM", timeZone } (default 04:00 UTC), { everyMs }, or false
session.maxTurns    // optional: a new session after this many runs
session.memoryKey   // default "brainstem:{scope}"; null to leave it out

prompt.context      // default true: include facts.context (earlier messages)
prompt.system       // instructions added to the agent's system prompt for every
                    // run (Hermes `instructions`, not stored in the session)
prompt.instructions // optional text before every message
prompt.title        // default false: true puts the observation title above its message (an issue's title above its body)
prompt.template     // function(output) -> string (file configs only)
```

## Queue: the kanban board

Hermes serves its kanban API only on the management port, behind the management token. The plugin uses a **kanban intake** next to the agent instead: a sidecar with its own token that can only create and read tasks (hgd1-hermes `deploy/shared/kanban-intake`).

- **Retries:** every task carries an idempotency key derived from the delivery, so a retried delivery doesn't create a second task.
- **No intake:** with `queue.via: "agent"` the plugin asks the agent, in a short run outside the session, to put the task on its own board. That costs a model turn.

## Dispatch: runs and sessions

1. **Session:** deliveries with the same scope share one Hermes session. With `scope: "input"` that is one session per input entry, for example one Matrix DM.
   - A session lasts until `rotate` (by default every day at 04:00 in `timeZone`) or until `maxTurns` runs.
   - Runs in one session take turns, even across cores; plugin state holds a claim per session.
2. **Starting the run:** `POST /v1/runs`, with:
   - the message;
   - the session's id (the first run of a session starts it);
   - an `Idempotency-Key` from the delivery;
   - `X-Hermes-Session-Key` (`session.memoryKey`), which keeps the agent's long-term memory for this scope across sessions.
3. **Watching:** the plugin polls `GET /v1/runs/{id}` until the run completes, fails or is cancelled.
   - **Lost lease or shutdown:** the plugin stops watching but leaves the run alone. The retried delivery finds the run in plugin state and resumes watching it.
   - **Failed run:** the delivery fails, and its retry starts a new run in the same session.
   - **Past `timeoutMs`:** the run is stopped (`onTimeout: "stop"`) or left running (`"keep"`), and the delivery fails for good.

Hermes keeps a session small on its own: context compression and idle compaction are set in the agent's config (`compression.*`). The plugin's part is rotation.

## Reply back to the core

With `dispatch.handoff.enabled`, the reply comes back to the core as an observation:

```js
source = { type: "hermes", name: "<name>" }
type   = "agent_reply", or "agent_reaction" when the answer is exactly one emoji
state  = "completed"
title  = "Reply to: <request title>"
message = the reply

data.hermes = {
  scope, runId, sessionId,
  attempt,        // 1, then 2 for a re-prompt, ...
  reply,
  reaction,       // the emoji for an agent_reaction, else null
  decision,       // the decision the agent chose (handoff.decisions), else null
  request: { observationId, source, type, title, message, data, context }
}
```

- **Deciding:** give this destination entry a [decision profile](../configuration.md#decision-profiles); the replies it hands back are decided with it.
- **Re-prompting:** a reply dispatched back to this destination becomes a re-prompt in the same session ("Brainstem reviewed your previous reply…").
- **Posting the reply:** the [Matrix messages destination](../matrix-destination.md) posts an `agent_reply` as a reply to the message it answers, which it finds in `data.hermes.request.data`. With `as: "reaction"` it puts an `agent_reaction` on that message as a reaction.
- **Choosing:** the agent decides between a written reply and a reaction. Tell it so in `prompt.system`, for example: "Your answer is posted in a Matrix chat as a reply to the message. If a reaction fits better, answer with exactly one emoji and nothing else; it is shown as a reaction."
- **Loops:** `runtime.handoff.maxDepth` caps re-prompt loops.

### The agent chooses the decision

With `dispatch.handoff.decisions`, the agent decides what happens next. Its answer starts with a line `decision: <decision>`, one of the listed ones. That line sets the handoff's `facts.minimum_decision` and is left out of the reply. Without a valid line, `minimumDecision` applies. Give the entry a profile with thresholds above 1, so the agent's choice is the decision.

For example, a triage agent decides whether a coding agent starts on an issue now or the issue waits on the board:

```js
{
  id: "bitch-issues", module: "@brainstem-dev/plugin-hermes", profile: "agent-reply",
  sources: ["github"], types: ["issue"],
  config: {
    name: "bitch",
    dispatch: { handoff: { enabled: true, type: "issue_triage", reactionType: false, minimumDecision: "queue", decisions: ["dispatch", "queue"] } },
    prompt: { system: "... Your answer's first line is exactly `decision: dispatch` or `decision: queue` ..." }
  }
},
{ id: "bob", module: "@brainstem-dev/plugin-hermes", decisions: ["queue", "dispatch"], sources: ["hermes"], types: ["issue_triage"], config: { name: "bob", ... } }
```

- **Handing on:** a destination for another agent gets the original request, then the first agent's answer as "Notes from <name>", in its own session. Only a reply that comes back to the agent that wrote it is a re-prompt.
- **Card titles:** use paths into the request, for example `queue.title: "{data.hermes.request.source.name}#{data.hermes.request.data.number}: {data.hermes.request.title}"`.
- **Telling someone:** a Matrix `message` destination with a `roomId` for the same type posts the agent's reply there.

## Access on Kubernetes

The calling pods need:
- the `hermes.buunk.org/client: "true"` label on their namespace and pod template;
- egress to the agent on 8642 and 8650;
- the tokens as env vars, from a Secret in their own namespace.
