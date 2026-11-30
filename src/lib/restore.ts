import { planRecheckAll } from "./provider-plans";
import { coercePersisted, type PersistFallback } from "./persist";
import { applyProjectAction, type MachineState } from "./project-machine";

/**
 * Put a stored snapshot back, then recheck every bot against the live vault and CLI set.
 * A binding that is no longer ok is blocked and can raise an error event. The model id stays.
 */
export function restoreConsole<T extends MachineState>(state: T, raw: unknown): T {
  const fallback: PersistFallback = state;
  const snapshot = coercePersisted(raw, fallback);
  if (!snapshot) return state;
  const merged = {
    ...state,
    ...snapshot,
    dispatchError: null,
    notice: null,
    callFailures: {} as Record<string, number>,
    consoleBanner: null,
    tasks: snapshot.tasks.map((task) =>
      task.modelRun === "pending"
        ? {
            ...task,
            modelRun: undefined,
            status: "blocked" as const,
            blockReason: "刷新时调用中断，请重试",
          }
        : { ...task, modelRun: undefined },
    ),
  };
  const plan = planRecheckAll(merged.agents, new Date().toISOString());
  const blockIds = plan.updates
    .filter((update) => {
      const current = merged.agents.find((agent) => agent.id === update.agentId);
      return current?.model != null && current.model.availability !== update.availability && update.availability !== "ok";
    })
    .map((update) => update.agentId);
  const restored = applyProjectAction(merged, {
    type: "apply-availability",
    updates: plan.updates,
    blockIds,
  });
  const readyIds = new Set(
    restored.agents
      .filter((agent) => agent.runtime !== "blocked" && agent.model?.availability === "ok")
      .map((agent) => agent.id),
  );
  return {
    ...restored,
    emittedKeys: restored.emittedKeys.filter((key) => {
      const match = key.match(/^error:agent:([^:]+)$/);
      return match == null || !readyIds.has(match[1] ?? "");
    }),
  };
}
