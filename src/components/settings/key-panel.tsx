"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useConsole } from "@/lib/console-store";
import { keyCardView } from "@/lib/key-status-copy";
import { OFFICIAL_PROVIDERS } from "@/lib/providers/official";
import { checkModel, firstListedModel, takeCheckUsage } from "@/lib/providers";
import {
  checkHarnessProviderModel,
  clearHarnessKeys,
  deleteHarnessKey,
  saveHarnessKey,
} from "@/lib/harness/client";
import {
  KEY_BROWSER_NOTE,
  KEY_CANCEL,
  KEY_CLEAR,
  KEY_CLEAR_ALL,
  KEY_CLEARED,
  KEY_LOCAL_NOTE,
  KEY_PLACEHOLDER,
  KEY_REPLACE,
  KEY_SAVE,
  THINK_AGAIN,
} from "@/lib/ui-terms";
import {
  clearAllUserKeys,
  clearUserKey,
  readUserKeyTail,
  saveUserKey,
  subscribeUserKeys,
  userKeyCount,
  userKeyToken,
} from "@/lib/user-keys";

const LABELS: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  deepseek: "DeepSeek",
  google: "Google",
  xai: "xAI",
};

export interface SharedRow {
  provider: string;
  sharedAvailable: boolean;
}

interface CheckState {
  checking: boolean;
  code?: string;
  httpStatus?: number | null;
  modelId?: string;
  retryAfterMs?: number | null;
  missingNames?: string;
  keySource?: "user" | "shared" | "none";
  epoch?: number;
}

function namesFrom(message: string | undefined): string {
  const mark = "还缺 ";
  const at = message?.lastIndexOf(mark) ?? -1;
  if (at < 0 || !message) return "";
  return message.slice(at + mark.length).replace(/。$/, "");
}

export function KeyPanel({ shared, reachable }: { shared: SharedRow[]; reachable: boolean }) {
  const { state, localKeyTails, refreshKeyTails } = useConsole();
  const anyShared = shared.some((row) => row.sharedAvailable);
  const [banner, setBanner] = useState(false);
  const [confirm, setConfirm] = useState<{ mode: "all" | "one"; providers: string[] } | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const browserCount = useSyncExternalStore(subscribeUserKeys, userKeyCount, () => 0);
  const localCount = Object.values(localKeyTails).filter((entry) => entry.present).length;
  const count = Math.max(browserCount, localCount);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (confirm && !dialog.open && typeof dialog.showModal === "function") {
      dialog.showModal();
      dialog.querySelector<HTMLButtonElement>("[data-testid='key-clear-dismiss']")?.focus();
    }
    if (!confirm && dialog.open) dialog.close();
  }, [confirm]);

  useEffect(() => {
    if (!banner) return;
    const timer = window.setTimeout(() => setBanner(false), 3000);
    return () => window.clearTimeout(timer);
  }, [banner]);

  function finishClear(next: { mode: "all" | "one"; providers: string[] }) {
    if (next.mode === "all") {
      clearAllUserKeys();
      if (state.harnessStatus === "connected") {
        void clearHarnessKeys().then(() => refreshKeyTails());
      }
    } else {
      const target = next.providers[0] ?? "";
      clearUserKey(target);
      if (state.harnessStatus === "connected" && target) {
        void deleteHarnessKey(target).then(() => refreshKeyTails());
      }
    }
    setConfirm(null);
    setBanner(true);
  }

  return (
    <section className="project-section" aria-labelledby="key-title">
      <div className="key-head">
        <h2 id="key-title" className="t-md">
          密钥 <span className="t-xs muted">API Key</span>
        </h2>
        <button type="button" className="text-button key-clear" data-testid="key-clear-all" disabled={count === 0} onClick={() => {
          const names = OFFICIAL_PROVIDERS.filter(
            (provider) => readUserKeyTail(provider).present || localKeyTails[provider]?.present,
          );
          setConfirm({ mode: "all", providers: [...names] });
        }}>
          {KEY_CLEAR_ALL}
        </button>
      </div>
      <div className="key-note">
        <p data-testid="key-storage-note">
          {state.harnessStatus === "connected" ? KEY_LOCAL_NOTE : KEY_BROWSER_NOTE}
        </p>
        <p data-testid="key-shared-note">
          {anyShared ? (
            <>部署方已开启共享密钥：打开本网址的人都在花<span className="key-quota">部署方的额度</span>。你没填的服务商会先用共享额度，填了自己的就只用你的。</>
          ) : null}
        </p>
      </div>
      <div className="key-grid">
        {OFFICIAL_PROVIDERS.map((provider) => (
          <KeyCard
            key={provider}
            provider={provider}
            label={LABELS[provider] ?? provider}
            sharedAvailable={shared.find((row) => row.provider === provider)?.sharedAvailable === true}
            reachable={reachable}
            onClear={() => setConfirm({ mode: "one", providers: [provider] })}
          />
        ))}
      </div>
      {confirm ? (
      <dialog
        ref={dialogRef}
        className="confirm"
        onCancel={(event) => {
          event.preventDefault();
          setConfirm(null);
        }}
        onClick={(event) => {
          if (event.target === dialogRef.current) setConfirm(null);
        }}
      >
        <h2 className="t-lg">
          {confirm.mode === "all"
            ? state.harnessStatus === "connected"
              ? "清除本机加密库里的全部密钥？"
              : "清除本浏览器里的全部密钥？"
            : `清除 ${LABELS[confirm.providers[0] ?? ""] ?? ""} 密钥？`}
        </h2>
        <p className="confirm-copy">
          {confirm.mode === "all"
            ? `共 ${confirm.providers.length} 把：${confirm.providers.map((item) => LABELS[item] ?? item).join("、")}。清除后需要重填才能调用真实模型。`
            : shared.find((row) => row.provider === confirm.providers[0])?.sharedAvailable
              ? state.harnessStatus === "connected"
                ? "只清除本机加密存储里的这一把，不影响别人。清除后改用部署方的共享额度。"
                : "只清除本浏览器里存的这一把，不影响别人。清除后改用部署方的共享额度。"
              : `${state.harnessStatus === "connected" ? "只清除本机加密存储里的这一把" : "只清除本浏览器里存的这一把"}，不影响别人。清除后，用 ${LABELS[confirm.providers[0] ?? ""] ?? ""} 模型的门人会显示缺密钥，直到你重填。`}
        </p>
        <div className="confirm-actions">
          <Button type="button" variant="outline" data-testid="key-clear-dismiss" onClick={() => setConfirm(null)}>
            {THINK_AGAIN}
          </Button>
          <Button type="button" variant="destructive" data-testid="key-clear-confirm" onClick={() => finishClear(confirm)}>
            确认清除
          </Button>
        </div>
      </dialog>
      ) : null}
      {banner ? <p className="banner" role="status">{KEY_CLEARED}</p> : null}
    </section>
  );
}

function KeyCard({
  provider,
  label,
  sharedAvailable,
  reachable,
  onClear,
}: {
  provider: string;
  label: string;
  sharedAvailable: boolean;
  reachable: boolean;
  onClear: () => void;
}) {
  const { state, dispatch, localKeyTails, refreshKeyTails } = useConsole();
  const token = useSyncExternalStore(subscribeUserKeys, () => userKeyToken(provider), () => "loading");
  const [draft, setDraft] = useState("");
  const [replacing, setReplacing] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [modelId, setModelId] = useState("");
  const [check, setCheck] = useState<CheckState>({ checking: false });
  const [seenToken, setSeenToken] = useState(token);
  const [epoch, setEpoch] = useState(0);
  const [sharedRun, setSharedRun] = useState(0);
  const run = useRef<AbortController | null>(null);
  const cardRef = useRef<HTMLElement>(null);
  if (token !== seenToken) {
    setSeenToken(token);
    if (seenToken !== "loading" && seenToken !== "absent" && token === "absent") {
      const nextEpoch = epoch + 1;
      setEpoch(nextEpoch);
      setDraft("");
      setReplacing(false);
      setCheck(sharedAvailable ? { checking: true, keySource: "shared", epoch: nextEpoch } : { checking: false, epoch: nextEpoch });
      if (sharedAvailable) setSharedRun(nextEpoch);
    }
  }

  const localEntry = localKeyTails[provider];
  const stored = token !== "loading" && (token !== "absent" || localEntry?.present === true);
  const tail = token.startsWith("tail:") ? token.slice(5) : (localEntry?.tail ?? null);
  const source = stored || !sharedAvailable ? "user" : "shared";
  const staleUserCheck = !stored && !check.checking && check.keySource === "user" && Boolean(check.code);
  const shown = staleUserCheck
    ? { checking: sharedAvailable, code: undefined, httpStatus: null, modelId: undefined, retryAfterMs: null, missingNames: undefined, keySource: sharedAvailable ? "shared" as const : undefined }
    : check;
  const column = shown.keySource === "user" || shown.keySource === "shared" ? shown.keySource : source;
  const view = token === "loading"
    ? null
    : keyCardView({
        keySource: column,
        stored,
        tail,
        sharedAvailable,
        reachable,
        checking: shown.checking,
        code: shown.code,
        httpStatus: shown.httpStatus,
        modelId: shown.modelId,
        retryAfterMs: shown.retryAfterMs,
        missingNames: shown.missingNames,
        providerLabel: label,
      });
  const editing = token !== "loading" && (!stored || replacing);

  useEffect(() => {
    if (window.location.hash !== `#key-${provider}`) return;
    const card = cardRef.current;
    if (!card) return;
    card.dataset.focus = "true";
    card.focus();
    const timer = window.setTimeout(() => {
      delete card.dataset.focus;
    }, 2000);
    return () => window.clearTimeout(timer);
  }, [provider, token]);

  function runCheck(nextModelId: string, assumeStored = false) {
    run.current?.abort();
    const controller = new AbortController();
    run.current = controller;
    const typed = nextModelId.trim() || firstListedModel(provider);
    const started = epoch;
    const useHarness = state.harnessStatus === "connected";
    setCheck({ checking: true, modelId: typed, epoch: started });
    void (async () => {
      try {
        const now = new Date().toISOString();
        const binding = useHarness
          ? await checkHarnessProviderModel(provider, typed, now, controller.signal)
          : await checkModel(
              { provider, modelId: typed, channel: "api_key", credentialRef: `key:${provider}` },
              now,
              controller.signal,
            );
        if (controller.signal.aborted || run.current !== controller) return;
        const hasStored =
          assumeStored ||
          userKeyToken(provider) !== "absent" ||
          localEntry?.present === true;
        const code = binding.availability === "ok" ? "ok" : binding.checkError?.code;
        const sourceNow = binding.keySource === "user" || binding.keySource === "shared"
          ? binding.keySource
          : !hasStored && sharedAvailable ? "shared" : "user";
        const judged = keyCardView({
          keySource: sourceNow,
          stored: sourceNow === "user" && hasStored,
          sharedAvailable,
          reachable,
          code,
          httpStatus: binding.checkError?.httpStatus ?? null,
          modelId: typed,
          retryAfterMs: binding.checkError?.retryAfterMs ?? null,
          missingNames: namesFrom(binding.checkError?.message),
          providerLabel: label,
        });
        if (judged.warn && code) console.warn({ code, keySource: sourceNow, provider });
        setCheck((current) => current.epoch !== started ? current : {
          checking: false,
          code,
          httpStatus: binding.checkError?.httpStatus ?? null,
          modelId: typed,
          retryAfterMs: binding.checkError?.retryAfterMs ?? null,
          missingNames: namesFrom(binding.checkError?.message),
          keySource: sourceNow,
          epoch: started,
        });
        const bots = state.agents.filter((agent) => agent.model?.channel === "api_key" && agent.model.provider === provider);
        for (const agent of bots) {
          dispatch({
            type: "recover-agent",
            agentId: agent.id,
            availability: binding.availability,
            checkedAt: binding.checkedAt,
            checkError: binding.checkError ?? null,
          });
          if (agent.projectId) {
            dispatch({
              type: "record-check",
              projectId: agent.projectId,
              agentId: agent.id,
              latencyMs: binding.checkLatencyMs ?? 0,
              usage: takeCheckUsage(agent.model?.credentialRef ?? "", agent.model?.modelId ?? typed),
            });
          }
        }
      } catch {
        if (controller.signal.aborted) return;
        const hasStored =
          assumeStored ||
          userKeyToken(provider) !== "absent" ||
          localEntry?.present === true;
        const failedSource = !hasStored && sharedAvailable ? "shared" : "user";
        setCheck((current) => current.epoch !== started ? current : { checking: false, code: "network", httpStatus: null, modelId: typed, keySource: failedSource, epoch: started });
      }
    })();
  }

  useEffect(() => {
    if (sharedRun === 0) return;
    const controller = new AbortController();
    run.current = controller;
    const typed = modelId.trim() || firstListedModel(provider);
    const started = sharedRun;
    void checkModel(
      { provider, modelId: typed, channel: "api_key", credentialRef: `key:${provider}` },
      new Date().toISOString(),
      controller.signal,
    ).then((binding) => {
      if (controller.signal.aborted || run.current !== controller) return;
      const code = binding.availability === "ok" ? "ok" : binding.checkError?.code;
      const sourceNow = binding.keySource === "user" || binding.keySource === "shared" ? binding.keySource : "shared";
      setCheck((current) => current.epoch !== started ? current : {
        checking: false,
        code,
        httpStatus: binding.checkError?.httpStatus ?? null,
        modelId: typed,
        retryAfterMs: binding.checkError?.retryAfterMs ?? null,
        missingNames: namesFrom(binding.checkError?.message),
        keySource: sourceNow,
        epoch: started,
      });
    }).catch(() => {
      if (controller.signal.aborted) return;
      const failedSource = userKeyToken(provider) === "absent" && sharedAvailable ? "shared" : "user";
      setCheck((current) => current.epoch !== started ? current : {
        checking: false,
        code: "network",
        httpStatus: null,
        modelId: typed,
        keySource: failedSource,
        epoch: started,
      });
    });
    return () => controller.abort();
  }, [sharedRun, modelId, provider, sharedAvailable]);

  return (
    <article ref={cardRef} id={`key-${provider}`} className="worker-block key-card" tabIndex={-1} data-testid={`key-card-${provider}`}>
      <div className="key-card-head">
        <strong>{label}</strong>
        {view ? <span className="key-chip" data-tone={view.tone}>{view.chip}</span> : <span className="key-chip" data-tone="ink">展卷中…</span>}
      </div>
      <p className="key-line">{view ? view.line : "展卷中…"}</p>
      {saveError ? (
        <p className="key-line" role="alert" data-testid={`key-save-error-${provider}`}>
          {saveError}
        </p>
      ) : null}
      {token === "loading" ? <div className="key-row" aria-hidden="true" /> : editing ? (
        <div className="key-row">
          <div className="field">
            <label htmlFor={`key-field-${provider}`}>{label} 密钥</label>
            <Input
              id={`key-field-${provider}`}
              data-testid={`key-input-${provider}`}
              type="password"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              placeholder={KEY_PLACEHOLDER}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
          </div>
          <Button type="button" variant="outline" data-testid={`key-save-${provider}`} disabled={draft.trim().length === 0} onClick={() => {
            const secret = draft;
            setDraft("");
            setReplacing(false);
            setSaveError(null);
            setCheck({ checking: false });
            if (state.harnessStatus === "connected") {
              // Desktop/local harness mode: store encrypted in ~/.yishitang/keys.json only;
              // never write a plaintext duplicate into browser localStorage.
              clearUserKey(provider);
              void saveHarnessKey(provider, secret).then((saved) => {
                if (!saved || !saved.present) {
                  setSaveError(saved?.error ?? "本机密钥加密保存失败，已拒绝明文落盘。");
                  return refreshKeyTails();
                }
                return refreshKeyTails().then(() => runCheck(modelId, true));
              });
            } else {
              saveUserKey(provider, secret);
              runCheck(modelId, true);
            }
          }}>
            {KEY_SAVE}
          </Button>
          {replacing ? (
            <button type="button" className="text-button" data-testid={`key-cancel-${provider}`} onClick={() => { setDraft(""); setReplacing(false); }}>
              {KEY_CANCEL}
            </button>
          ) : null}
        </div>
      ) : (
        <div className="key-row">
          <span className="mono" data-testid={`key-tail-${provider}`}>{tail ? `····${tail}` : "已存"}</span>
          <button type="button" className="text-button" data-testid={`key-replace-${provider}`} onClick={() => setReplacing(true)}>
            {KEY_REPLACE}
          </button>
          <button type="button" className="text-button key-clear" data-testid={`key-clear-${provider}`} onClick={onClear}>
            {KEY_CLEAR}
          </button>
        </div>
      )}
      <div className="key-check-row">
        <div className="field">
          <label htmlFor={`model-${provider}`}>手填 modelId</label>
          <Input id={`model-${provider}`} value={modelId} autoCapitalize="off" autoCorrect="off" spellCheck={false} onChange={(event) => setModelId(event.target.value)} />
        </div>
        <Button className="recheck" type="button" variant="outline" disabled={shown.checking} onClick={() => runCheck(modelId)}>
          {shown.checking ? "查验中…" : "重新查验"}
        </Button>
      </div>
    </article>
  );
}
