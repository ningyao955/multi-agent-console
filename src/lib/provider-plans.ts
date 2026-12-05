import type { Agent } from "@/lib/domain";
import type { Availability } from "@/lib/domain/project";
import { checkBindingSync, getProviderAdapter } from "@/lib/providers/mock-adapter";

export interface AvailabilityUpdate {
  agentId: string;
  availability: Availability;
  checkedAt: string;
}

function recheck(agents: Agent[], now: string): AvailabilityUpdate[] {
  return agents
    .filter((agent) => agent.model)
    .map((agent) => {
      const model = agent.model!;
      const checked = checkBindingSync(
        {
          provider: model.provider,
          modelId: model.modelId,
          channel: model.channel,
          credentialRef: model.credentialRef,
        },
        now,
      );
      return { agentId: agent.id, availability: checked.availability, checkedAt: now };
    });
}

export function planDropAgent(agent: Agent, agents: Agent[], now: string) {
  if (!agent.model) return null;
  getProviderAdapter().markRefDown(agent.model.credentialRef);
  const affected = agents.filter((item) => item.model?.credentialRef === agent.model?.credentialRef);
  const updates = recheck(affected, now);
  return {
    updates,
    blockIds: updates.filter((item) => item.availability !== "ok").map((item) => item.agentId),
  };
}

/** Availability only. Does not repair a drilled-down ref. */
export function planRecheckAgent(agent: Agent, now: string) {
  if (!agent.model) return null;
  const checked = checkBindingSync(
    {
      provider: agent.model.provider,
      modelId: agent.model.modelId,
      channel: agent.model.channel,
      credentialRef: agent.model.credentialRef,
    },
    now,
  );
  return {
    availability: checked.availability,
    checkedAt: checked.checkedAt,
    checkError: checked.checkError ?? null,
  };
}

export function planRecover(agent: Agent, now: string) {
  if (!agent.model) return null;
  getProviderAdapter().restoreRef(agent.model.credentialRef);
  const checked = checkBindingSync(
    {
      provider: agent.model.provider,
      modelId: agent.model.modelId,
      channel: agent.model.channel,
      credentialRef: agent.model.credentialRef,
    },
    now,
  );
  return { availability: checked.availability, checkedAt: checked.checkedAt };
}

/**
 * Recheck legacy non-API bindings on refresh without hitting remote HTTP APIs.
 * Active HTTP API bindings are checked explicitly by the user or Harness.
 */
export function planRecheckAll(agents: Agent[], now: string) {
  const updates = recheck(
    agents.filter((agent) => agent.model?.channel === "cli"),
    now,
  );
  return {
    updates,
    blockIds: updates.filter((item) => item.availability !== "ok").map((item) => item.agentId),
  };
}

export function planRefreshProvider(provider: string, agents: Agent[], now: string) {
  const affected = agents.filter((agent) => agent.model?.provider === provider);
  return { updates: recheck(affected, now), blockIds: [] as string[] };
}
