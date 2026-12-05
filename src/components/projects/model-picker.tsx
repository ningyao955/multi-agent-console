"use client";

import Link from "next/link";
import { useId, useState, useSyncExternalStore } from "react";
import { Input } from "@/components/ui/input";
import { useKeySource } from "@/components/settings/key-failure-note";
import { useOptionalConsole } from "@/lib/console-store";
import { checkHarnessProviderModel } from "@/lib/harness/client";
import { agentKeyLine } from "@/lib/key-status-copy";
import { OFFICIAL_PROVIDERS } from "@/lib/providers/official";
import { subscribeUserKeys, userKeyToken } from "@/lib/user-keys";
import { availabilityHint, modelChoiceLabel, type ModelBinding } from "@/lib/domain/project";
import { checkModel, listCatalog, type CatalogItem } from "@/lib/providers";

let pendingChecks = 0;
const pendingListeners = new Set<() => void>();

function setPending(delta: number) {
  pendingChecks = Math.max(0, pendingChecks + delta);
  for (const listener of pendingListeners) listener();
}

export function useModelChecksPending() {
  return useSyncExternalStore(
    (listener) => {
      pendingListeners.add(listener);
      return () => pendingListeners.delete(listener);
    },
    () => pendingChecks,
    () => 0,
  );
}

export function ModelPicker({
  name,
  model,
  onChange,
}: {
  name: string;
  model: ModelBinding;
  onChange: (model: ModelBinding) => void;
}) {
  const consoleCtx = useOptionalConsole();
  const useHarnessCheck = consoleCtx?.state.harnessStatus === "connected";
  const hintId = useId();
  const source = useKeySource(model.provider);
  const keyLine = agentKeyLine(model, source);
  const listId = useId();
  const customId = useId();
  const [customModelId, setCustomModelId] = useState("");
  const [customProvider, setCustomProvider] = useState("openai");
  const [checking, setChecking] = useState(false);
  const catalog = listCatalog();
  const api = catalog.filter((item) => item.channel === "api_key");
  const selectedKey = `${model.channel}:${model.provider}:${model.modelId}`;

  async function choose(item: CatalogItem) {
    setChecking(true);
    setPending(1);
    try {
      const now = new Date().toISOString();
      onChange(
        useHarnessCheck && item.channel === "api_key"
          ? await checkHarnessProviderModel(item.provider, item.modelId, now)
          : await checkModel(
              {
                provider: item.provider,
                modelId: item.modelId,
                channel: item.channel,
                credentialRef: item.credentialRef,
              },
              now,
            ),
      );
    } finally {
      setChecking(false);
      setPending(-1);
    }
  }

  async function checkCustom() {
    const modelId = customModelId.trim();
    if (!modelId) return;
    setChecking(true);
    setPending(1);
    try {
      const now = new Date().toISOString();
      onChange(
        useHarnessCheck
          ? await checkHarnessProviderModel(customProvider, modelId, now)
          : await checkModel(
              {
                provider: customProvider,
                modelId,
                channel: "api_key",
                credentialRef: `key:${customProvider}`,
              },
              now,
            ),
      );
    } finally {
      setChecking(false);
      setPending(-1);
    }
  }

  return (
    <div className="model-block">
      <fieldset className="field-set" id={listId}>
        <legend className="field-legend">模型</legend>
        <ModelGroup title="API Key" items={api} name={name} selectedKey={selectedKey} onChoose={choose} />
        <div className="field">
          <label htmlFor={customId}>手填模型 ID</label>
          <Input
            id={customId}
            value={customModelId}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            onChange={(event) => setCustomModelId(event.target.value)}
          />
          <label className="t-sm" htmlFor={`${customId}-provider`}>
            厂商
          </label>
          <select
            id={`${customId}-provider`}
            value={customProvider}
            onChange={(event) => setCustomProvider(event.target.value)}
          >
            {api
              .filter((item, index) => api.findIndex((other) => other.provider === item.provider) === index)
              .map((item) => (
                <option key={item.provider} value={item.provider}>
                  {item.providerLabel}
                </option>
              ))}
          </select>
          <button type="button" className="text-button" onClick={() => void checkCustom()}>
            检查这个模型
          </button>
        </div>
      </fieldset>
      {checking ? <p className="t-sm">检查中</p> : null}
      <div id={hintId} aria-live="polite">
        {model.availability === "ok" ? (
          <p className="t-sm muted">可用性：可用。选中后不会再自动换成别的模型。</p>
        ) : (
          <div className="availability-note">
            <p className="field-error">{keyLine?.line ?? availabilityHint(model)}</p>
            <p className="inline-actions">
              {keyLine?.showLink ? (
                <Link href={`/settings/connections#key-${keyLine.provider}`} data-testid="key-goto-connections">去通联</Link>
              ) : (
                <Link href="/settings/connections">去连接</Link>
              )}
              <button
                type="button"
                className="text-button"
                onClick={() => document.getElementById(listId)?.querySelector("input")?.focus()}
              >
                换一个模型
              </button>
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

function ModelGroup({
  title,
  items,
  name,
  selectedKey,
  onChoose,
}: {
  title: string;
  items: CatalogItem[];
  name: string;
  selectedKey: string;
  onChoose: (item: CatalogItem) => void | Promise<void>;
}) {
  const consoleCtx = useOptionalConsole();
  const stored = useSyncExternalStore(
    subscribeUserKeys,
    () => OFFICIAL_PROVIDERS.map((provider) => `${provider}:${userKeyToken(provider)}`).join(","),
    () => "",
  );
  return (
    <fieldset className="field-set">
      <legend className="field-legend">{title}</legend>
      <div className="model-picker">
        {items.map((item) => {
          const key = `${item.channel}:${item.provider}:${item.modelId}`;
          const id = `${name}-${key}`;
          const hasLocalKey = consoleCtx?.localKeyTails?.[item.provider]?.present === true;
          return (
            <label key={key} className="model-option" data-ready={item.ready || hasLocalKey ? "true" : "false"}>
              <input
                id={id}
                type="radio"
                name={name}
                checked={selectedKey === key}
                onChange={() => onChoose(item)}
              />
              <span>
                {item.providerLabel} / {item.modelLabel}
              </span>
              <span className="t-sm">
                {modelChoiceLabel(item)}
                {item.channel === "api_key" && !item.ready && !hasLocalKey && stored.includes(`${item.provider}:absent`) ? "（缺密钥）" : ""}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
