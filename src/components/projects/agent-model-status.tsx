"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { Agent } from "@/lib/domain";
import { useConsole } from "@/lib/console-store";
import { checkHarnessProviderModel } from "@/lib/harness/client";
import { checkModel, listCatalog, takeCheckUsage } from "@/lib/providers";
import { modelSwitchChoices } from "@/lib/providers/model-switch";
import { presentError } from "@/lib/providers/errors";
import { CHECKING, RECHECK, SWITCH_MODEL } from "@/lib/ui-terms";

export function AgentModelStatus({ agent }: { agent: Agent }) {
  const attempt = agent.modelSwitchAttempt;
  if (!attempt) return null;
  const available = agent.runtime !== "blocked" && agent.model?.availability === "ok";
  if (available) {
    return (
      <p className="switch-note">
        新模型未通过：{attempt.checkError ? presentError(attempt.checkError.message, attempt.checkError.httpStatus) : "查验未过"}。仍在用 {agent.model?.modelId}。系统不会自动换模型。
      </p>
    );
  }
  return (
    <p className="field-error">
      {attempt.modelId} 未通过：{attempt.checkError ? presentError(attempt.checkError.message, attempt.checkError.httpStatus) : "查验未过"}。模型仍为 {agent.model?.modelId}，不会自动换。
    </p>
  );
}

export function ModelSwitch({ agent }: { agent: Agent }) {
  const { state, dispatch } = useConsole();
  const choices = modelSwitchChoices(listCatalog(), agent.model);
  const broken = agent.model?.availability !== "ok" || agent.runtime === "blocked";
  const [open, setOpen] = useState(broken);
  const [choice, setChoice] = useState(choices[0] ? choiceKey(choices[0]) : "");
  const [pending, setPending] = useState(false);
  const fieldId = `switch-${agent.id}`;
  return (
    <div className="model-switch">
      {open ? (
        <form
          className="model-switch-panel"
          onSubmit={(event) => {
            event.preventDefault();
            const item = choices.find((entry) => choiceKey(entry) === choice);
            if (!item || item.modelId.trim().length === 0) return;
            setPending(true);
            const now = new Date().toISOString();
            const checkPromise =
              state.harnessStatus === "connected" && item.channel === "api_key"
                ? checkHarnessProviderModel(item.provider, item.modelId, now)
                : checkModel(
                    {
                      provider: item.provider,
                      modelId: item.modelId,
                      channel: item.channel,
                      credentialRef: item.credentialRef,
                    },
                    now,
                  );
            void checkPromise
              .then((binding) => {
                dispatch({
                  type: "set-agent-model",
                  agentId: agent.id,
                  model: binding,
                  usage: takeCheckUsage(binding.credentialRef, binding.modelId),
                });
                if (binding.availability === "ok") setOpen(false);
              })
              .finally(() => setPending(false));
          }}
        >
          <label htmlFor={fieldId}>改用模型</label>
          <select id={fieldId} value={choice} onChange={(event) => setChoice(event.target.value)}>
            {choices.map((item) => (
              <option key={choiceKey(item)} value={choiceKey(item)}>
                {item.providerLabel} / {item.modelLabel}
              </option>
            ))}
          </select>
          <div className="inline-actions">
            <Button type="submit" disabled={pending || choice.length === 0}>
              {pending ? `${CHECKING}…` : "改用此模型"}
            </Button>
            <button type="button" className="text-button" onClick={() => setOpen(false)}>
              取消
            </button>
          </div>
          <p className="t-xs muted">系统不会自动换模型。</p>
        </form>
      ) : null}
      <Button type="button" variant="outline" data-testid="change-model" onClick={() => setOpen((value) => !value)}>
        {SWITCH_MODEL}
      </Button>
    </div>
  );
}

export function recheckLabel(pending: boolean): string {
  if (pending) return `${CHECKING}…`;
  return RECHECK;
}

function choiceKey(item: { channel: string; provider: string; modelId: string }): string {
  return `${item.channel}:${item.provider}:${item.modelId}`;
}
