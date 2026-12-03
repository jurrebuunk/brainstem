import { hermesRequest } from "./client.mjs";
import { taskFor } from "./prompt.mjs";
import { deliveryKey, runAgent } from "./run.mjs";

/*
 * queue: put the work on the agent's kanban board, for it to do at
 * its own pace. Through the kanban intake (hgd1-hermes
 * deploy/shared/kanban-intake), or, with via "agent", by asking the
 * agent in a one-off run to file the task itself.
 */
export async function queueTask(ctx, hermes, output) {
  const task =
    taskFor(hermes, output);

  if (hermes.queue.via === "agent") {
    const result =
      await runAgent(ctx, hermes, {
        input: [
          "Add the following to your kanban board as one task, and stop: don't start the work now.",
          `Task title: ${task.title}`,
          `Tenant: ${hermes.queue.tenant}`,
          "",
          task.body
        ].join("\n"),
        scope: null,
        timeoutMs: Math.min(hermes.dispatch.timeoutMs, 5 * 60_000)
      });

    ctx.logger.info?.("hermes task filed by the agent", { runId: result.runId });
    return { via: "agent", runId: result.runId };
  }

  const response =
    await hermesRequest({
      baseUrl: hermes.queue.intakeUrl,
      token: hermes.queue.intakeToken,
      method: "POST",
      path: "/tasks",
      body: {
        title: task.title,
        body: task.body,
        tenant: hermes.queue.tenant,
        priority: hermes.queue.priority,
        triage: hermes.queue.triage,
        // The same on every retry: the board returns the existing task.
        idempotency_key: `brainstem-${deliveryKey(ctx)}`,
        ...(hermes.queue.assignee ? { assignee: hermes.queue.assignee } : {}),
        ...(hermes.queue.skills ? { skills: hermes.queue.skills } : {}),
        ...(hermes.queue.maxRuntimeSeconds ? { max_runtime_seconds: hermes.queue.maxRuntimeSeconds } : {})
      },
      signal: ctx.signal,
      timeoutMs: hermes.requestTimeoutMs
    });

  const taskId =
    response.task?.id ?? null;

  ctx.logger.info?.("hermes kanban task created", { taskId, title: task.title });
  return { via: "intake", taskId };
}
