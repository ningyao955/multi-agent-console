import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { demoProject, agents, auths, messages, sessions, tasks, users } from "./fixtures";
import { STORAGE_KEY, snapshotForStorage } from "./persist";
import { setProviderTransport } from "./providers";

function installDom() {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://127.0.0.1:3000/",
  });
  Object.assign(globalThis, {
    window: dom.window,
    self: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  return dom;
}

function userSnapshot(name: string) {
  return snapshotForStorage({
    users,
    agents: agents.map((agent) =>
      agent.id === "agent-exec"
        ? {
            ...agent,
            runtime: "blocked" as const,
            model: {
              provider: "deepseek",
              modelId: "deepseek-chat",
              channel: "api_key" as const,
              credentialRef: "key:deepseek",
              availability: "unverified" as const,
              checkedAt: "2026-11-13T00:00:00.000Z",
              checkError: { code: "model_not_found" as const, message: "该 key 下没有这个模型", httpStatus: null },
            },
          }
        : agent,
    ),
    tasks,
    auths,
    sessions,
    messages,
    projects: [{ ...demoProject, name }],
    alerts: [],
    events: [],
    traces: [],
    watchdogMessages: [],
    faults: [],
    ciFailures: [],
    emittedKeys: [],
    usage: {},
    usageUnknownCalls: {},
    monitorResume: {},
  });
}

test("ConsoleProvider does not persist the demo state before hydrate", async () => {
  const dom = installDom();
  const writes: string[] = [];
  const storage = dom.window.localStorage;
  const proto = Object.getPrototypeOf(storage) as Storage;
  const originalSet = proto.setItem;
  proto.setItem = function setItem(key: string, value: string) {
    if (key === STORAGE_KEY) writes.push(value);
    return originalSet.call(this, key, value);
  };
  storage.setItem(STORAGE_KEY, JSON.stringify(userSnapshot("用户项目")));
  writes.length = 0;
  setProviderTransport(() => new Promise<Response>(() => undefined));
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ConsoleProvider, useConsole } = await import("./console-store");

  function Probe() {
    const { state, hydrated } = useConsole();
    return (
      <p data-hydrated={hydrated ? "yes" : "no"}>{state.projects.map((project) => project.name).join(",")}</p>
    );
  }

  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await React.act(async () => {
      root.render(
        <React.StrictMode>
          <ConsoleProvider>
            <Probe />
          </ConsoleProvider>
        </React.StrictMode>,
      );
    });
    const text = dom.window.document.body.textContent ?? "";
    assert.equal(dom.window.document.querySelector("[data-hydrated]")?.getAttribute("data-hydrated"), "yes");
    assert.match(text, /用户项目/);
    assert.equal(text.includes("三席协同"), false);
    assert.ok(writes.length > 0, "expected a persist after hydrate");
    const first = JSON.parse(writes[0] ?? "{}") as { projects?: { name: string }[] };
    assert.equal(first.projects?.some((project) => project.name === "用户项目"), true);
    assert.equal(first.projects?.some((project) => project.name === "三席协同"), false);
    const stored = JSON.parse(storage.getItem(STORAGE_KEY) ?? "{}") as { projects?: { name: string }[] };
    assert.equal(stored.projects?.some((project) => project.name === "用户项目"), true);
    assert.equal(stored.projects?.some((project) => project.name === "三席协同"), false);
  } finally {
    proto.setItem = originalSet;
    await React.act(async () => root.unmount());
    setProviderTransport(null);
    dom.window.close();
  }
});

test("a failed model switch keeps the old model on the card", async () => {
  const dom = installDom();
  dom.window.localStorage.setItem(STORAGE_KEY, JSON.stringify(userSnapshot("用户项目")));
  setProviderTransport((path) => {
    if (String(path).includes("credentials")) return new Promise<Response>(() => undefined);
    return Promise.resolve(
      new Response(
        JSON.stringify({
          availability: "unverified",
          checkError: { code: "model_not_found", message: "该 key 下没有这个模型", httpStatus: null },
          latencyMs: 4,
          usage: null,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ConsoleProvider, useConsole } = await import("./console-store");
  const { AgentModelStatus, ModelSwitch } = await import("../components/projects/agent-model-status");

  function Card() {
    const { state, hydrated } = useConsole();
    const agent = state.agents.find((item) => item.id === "agent-exec");
    if (!hydrated || !agent) return <p>正在载入…</p>;
    const check = state.traces.some((trace) => trace.kind === "check" && trace.summary.includes("deepseek-flash"));
    return (
      <div>
        <AgentModelStatus agent={agent} />
        <ModelSwitch agent={agent} />
        <span data-runtime={agent.runtime} data-model={agent.model?.modelId} data-check={check ? "yes" : "no"} />
      </div>
    );
  }

  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await React.act(async () => {
      root.render(
        <React.StrictMode>
          <ConsoleProvider>
            <Card />
          </ConsoleProvider>
        </React.StrictMode>,
      );
    });
    const select = dom.window.document.querySelector("select");
    assert.ok(select);
    const labels = [...select.querySelectorAll("option")].map((option) => option.textContent ?? "");
    assert.equal(labels.some((label) => label.includes("CLI") || label.includes("手填模型")), false);
    assert.equal([...select.querySelectorAll("option")].some((option) => option.value.endsWith(":")), false);
    const flash = [...select.querySelectorAll("option")].find((option) => option.value.endsWith(":deepseek-flash"));
    assert.ok(flash);
    await React.act(async () => {
      select.value = flash.value;
      select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    const form = select.closest("form");
    assert.ok(form);
    await React.act(async () => {
      form.requestSubmit();
    });
    const status = dom.window.document.querySelector("[data-runtime]");
    assert.equal(status?.getAttribute("data-runtime"), "blocked");
    assert.equal(status?.getAttribute("data-model"), "deepseek-chat");
    assert.equal(status?.getAttribute("data-check"), "yes");
    const text = dom.window.document.body.textContent ?? "";
    assert.match(text, /模型仍为 deepseek-chat/);
    assert.match(text, /deepseek-flash 未通过：该 key 下没有这个模型/);
  } finally {
    await React.act(async () => root.unmount());
    setProviderTransport(null);
    dom.window.close();
  }
});

test("clicking the card recheck after an api_key drop drill does not restore the bot without key", async () => {
  const dom = installDom();
  setProviderTransport(async (path) => {
    if (String(path).includes("credentials")) {
      return new Response(
        JSON.stringify({
          providers: ["openai", "anthropic", "deepseek", "google"].map((provider) => ({
            provider,
            sharedAvailable: false,
          })),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        availability: "missing_key",
        checkError: { code: "no_key", message: "在通联里填自己的密钥。", httpStatus: null },
        latencyMs: 2,
        usage: null,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ConsoleProvider } = await import("./console-store");
  const { ProjectHome } = await import("../components/projects/project-home");
  const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime");
  const { demoProjectId } = await import("./fixtures");
  const { planRecover } = await import("./provider-plans");
  const { agents } = await import("./fixtures");
  const router = {
    back() {},
    forward() {},
    refresh() {},
    hmrRefresh() {},
    push() {},
    replace() {},
    prefetch() {},
    experimental_gesturePush() {},
    bfcacheId: "_b_0_",
  };
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await React.act(async () => {
      root.render(
        <AppRouterContext.Provider value={router}>
          <ConsoleProvider>
            <ProjectHome projectId={demoProjectId} />
          </ConsoleProvider>
        </AppRouterContext.Provider>,
      );
    });
    const drop = dom.window.document.querySelector("[data-testid='drill-drop-agent-exec']");
    assert.ok(drop instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      drop.click();
    });
    const card = [...dom.window.document.querySelectorAll(".team-card")].find((node) =>
      node.textContent?.includes("执行 Agent"),
    );
    assert.ok(card);
    assert.match(card.textContent ?? "", /受阻/);
    const recheck = card.querySelector("[data-testid='recheck-model']");
    assert.ok(recheck instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      recheck.click();
    });
    const after = [...dom.window.document.querySelectorAll(".team-card")].find((node) =>
      node.textContent?.includes("执行 Agent"),
    );
    assert.match(after?.textContent ?? "", /在通联里填自己的密钥/);
  } finally {
    const exec = agents.find((agent) => agent.id === "agent-exec");
    if (exec) planRecover(exec, "2026-11-13T03:02:00.000Z");
    await React.act(async () => root.unmount());
    setProviderTransport(null);
    dom.window.close();
  }
});

test("a saved key shows only its last four characters and follows storage events", async () => {
  const canary = "Ck9fR2mQpL4wX8nB3vH6sT1a";
  const dom = installDom();
  setProviderTransport(async (path) => {
    if (String(path).includes("credentials")) {
      return new Response(JSON.stringify({
        providers: ["openai", "anthropic", "deepseek", "google"].map((provider) => ({ provider, sharedAvailable: false })),
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ availability: "ok", checkError: null, latencyMs: 1, usage: null }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ConsoleProvider } = await import("./console-store");
  const { ConnectionsView } = await import("../components/settings/connections-view");
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await React.act(async () => {
      root.render(
        <ConsoleProvider>
          <ConnectionsView />
        </ConsoleProvider>,
      );
    });
    const input = dom.window.document.querySelector("[data-testid='key-input-openai']");
    assert.ok(input instanceof dom.window.HTMLInputElement);
    assert.equal(input.type, "password");
    await React.act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
      const tracker = (input as HTMLInputElement & { _valueTracker?: { setValue: (value: string) => void } })._valueTracker;
      tracker?.setValue("");
      setter?.call(input, canary);
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    const save = dom.window.document.querySelector("[data-testid='key-save-openai']");
    assert.ok(save instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      save.click();
    });
    const tail = dom.window.document.querySelector("[data-testid='key-tail-openai']");
    assert.ok(tail);
    const visible = tail.textContent ?? "";
    assert.equal(visible, `····${canary.slice(-4)}`);
    const html = dom.window.document.body.innerHTML;
    assert.equal(html.includes(canary), false);
    assert.equal(html.includes(canary.slice(0, 8)), false);
    assert.equal(html.includes(canary.slice(-8)), false);
    for (const attribute of tail.attributes) {
      assert.equal(attribute.value.includes(canary.slice(-4)), false);
    }
    const short = "shortkey";
    await React.act(async () => {
      dom.window.localStorage.setItem("console.userKeys.v1", JSON.stringify({ openai: { secret: short, tail: null } }));
      dom.window.dispatchEvent(new dom.window.StorageEvent("storage", { key: "console.userKeys.v1" }));
    });
    const after = dom.window.document.querySelector("[data-testid='key-tail-openai']");
    assert.equal(after?.textContent, "已存");
    assert.equal((dom.window.document.body.innerHTML).includes(short), false);
  } finally {
    dom.window.localStorage.removeItem("console.userKeys.v1");
    await React.act(async () => root.unmount());
    setProviderTransport(null);
    dom.window.close();
  }
});

test("clearing every key with one stored key uses the clear-all dialog", async () => {
  const dom = installDom();
  setProviderTransport(async (path) => {
    if (String(path).includes("credentials")) {
      return new Response(JSON.stringify({
        providers: ["openai", "anthropic", "deepseek", "google"].map((provider) => ({ provider, sharedAvailable: false })),
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ availability: "ok", checkError: null, latencyMs: 1, usage: null, keySource: "user" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ConsoleProvider } = await import("./console-store");
  const { ConnectionsView } = await import("../components/settings/connections-view");
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await React.act(async () => {
      root.render(
        <ConsoleProvider>
          <ConnectionsView />
        </ConsoleProvider>,
      );
    });
    const input = dom.window.document.querySelector("[data-testid='key-input-openai']");
    assert.ok(input instanceof dom.window.HTMLInputElement);
    await React.act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
      const tracker = (input as HTMLInputElement & { _valueTracker?: { setValue: (value: string) => void } })._valueTracker;
      tracker?.setValue("");
      setter?.call(input, "only-one-key");
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    const save = dom.window.document.querySelector("[data-testid='key-save-openai']");
    assert.ok(save instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      save.click();
    });
    const clearAll = dom.window.document.querySelector("[data-testid='key-clear-all']");
    assert.ok(clearAll instanceof dom.window.HTMLButtonElement);
    assert.equal(clearAll.disabled, false);
    await React.act(async () => {
      clearAll.click();
    });
    const text = dom.window.document.body.textContent ?? "";
    assert.match(text, /清除本浏览器里的全部密钥？/);
    assert.match(text, /共 1 把：OpenAI/);
    assert.equal(text.includes("清除 OpenAI 密钥？"), false);
  } finally {
    dom.window.localStorage.removeItem("console.userKeys.v1");
    await React.act(async () => root.unmount());
    setProviderTransport(null);
    dom.window.close();
  }
});

test("clearing a checked key drops the old result for one key and for every key", async () => {
  const dom = installDom();
  const checks: string[] = [];
  setProviderTransport(async (path, init) => {
    if (String(path).includes("credentials")) {
      return new Response(JSON.stringify({
        providers: [
          { provider: "openai", sharedAvailable: false },
          { provider: "anthropic", sharedAvailable: true },
          { provider: "deepseek", sharedAvailable: false },
          { provider: "google", sharedAvailable: false },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const header = new Headers(init?.headers).get("x-console-key");
    checks.push(header ? "user" : "shared");
    return new Response(JSON.stringify({
      availability: "ok",
      checkError: null,
      latencyMs: 1,
      usage: null,
      keySource: header ? "user" : "shared",
    }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ConsoleProvider } = await import("./console-store");
  const { ConnectionsView } = await import("../components/settings/connections-view");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const secret = "valid-key-value-1";

  async function typeInto(testId: string) {
    const input = dom.window.document.querySelector(`[data-testid='${testId}']`);
    assert.ok(input instanceof dom.window.HTMLInputElement);
    await React.act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
      const tracker = (input as HTMLInputElement & { _valueTracker?: { setValue: (value: string) => void } })._valueTracker;
      tracker?.setValue("");
      setter?.call(input, secret);
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  }

  function cardText(provider: string) {
    return dom.window.document.querySelector(`[data-testid='key-card-${provider}']`)?.textContent ?? "";
  }

  async function confirmClear() {
    const confirm = dom.window.document.querySelector("[data-testid='key-clear-confirm']");
    assert.ok(confirm instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      confirm.click();
    });
  }

  try {
    await React.act(async () => {
      root.render(
        <ConsoleProvider>
          <ConnectionsView />
        </ConsoleProvider>,
      );
    });
    await typeInto("key-input-openai");
    const save = dom.window.document.querySelector("[data-testid='key-save-openai']");
    assert.ok(save instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      save.click();
    });
    assert.match(cardText("openai"), /用你的密钥，可用。/);

    const clearOne = dom.window.document.querySelector("[data-testid='key-clear-openai']");
    assert.ok(clearOne instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      clearOne.click();
    });
    await confirmClear();
    assert.match(cardText("openai"), /缺密钥/);
    assert.match(cardText("openai"), /在通联里填自己的密钥。/);
    assert.equal(cardText("openai").includes("查验结果异常"), false);

    await typeInto("key-input-openai");
    const saveAgain = dom.window.document.querySelector("[data-testid='key-save-openai']");
    assert.ok(saveAgain instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      saveAgain.click();
    });
    assert.match(cardText("openai"), /用你的密钥，可用。/);
    const clearAll = dom.window.document.querySelector("[data-testid='key-clear-all']");
    assert.ok(clearAll instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      clearAll.click();
    });
    await confirmClear();
    assert.match(cardText("openai"), /缺密钥/);
    assert.match(cardText("openai"), /在通联里填自己的密钥。/);
    assert.equal(cardText("openai").includes("查验结果异常"), false);

    await typeInto("key-input-anthropic");
    const saveShared = dom.window.document.querySelector("[data-testid='key-save-anthropic']");
    assert.ok(saveShared instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      saveShared.click();
    });
    assert.match(cardText("anthropic"), /用你的密钥，可用。/);
    const before = checks.length;
    const clearShared = dom.window.document.querySelector("[data-testid='key-clear-anthropic']");
    assert.ok(clearShared instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      clearShared.click();
    });
    await confirmClear();
    assert.equal(checks.slice(before).includes("shared"), true);
    assert.match(cardText("anthropic"), /你没填密钥，正在用部署方的共享额度，可用。/);
    assert.equal(cardText("anthropic").includes("查验结果异常"), false);
    assert.equal(dom.window.document.body.innerHTML.includes(secret), false);
  } finally {
    dom.window.localStorage.removeItem("console.userKeys.v1");
    await React.act(async () => root.unmount());
    setProviderTransport(null);
    dom.window.close();
  }
});

test("a failed shared check shows the network line and leaves recheck enabled", async () => {
  const dom = installDom();
  setProviderTransport(async (path) => {
    if (String(path).includes("credentials")) {
      return new Response(JSON.stringify({
        providers: ["openai", "anthropic", "deepseek", "google"].map((provider) => ({ provider, sharedAvailable: true })),
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new TypeError("network down");
  });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ConsoleProvider } = await import("./console-store");
  const { ConnectionsView } = await import("../components/settings/connections-view");
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await React.act(async () => {
      root.render(
        <ConsoleProvider>
          <ConnectionsView />
        </ConsoleProvider>,
      );
    });
    const card = dom.window.document.querySelector("[data-testid='key-card-openai']");
    assert.ok(card);
    const recheck = card.querySelector("button.recheck");
    assert.ok(recheck instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      recheck.click();
    });
    const again = dom.window.document.querySelector("[data-testid='key-card-openai'] button.recheck");
    assert.ok(again instanceof dom.window.HTMLButtonElement);
    assert.equal(again.disabled, false);
    assert.match(dom.window.document.querySelector("[data-testid='key-card-openai']")?.textContent ?? "", /共享未过：网络中断。请检查网络后重新查验。/);
    assert.equal((dom.window.document.querySelector("[data-testid='key-card-openai']")?.textContent ?? "").includes("查验中"), false);
  } finally {
    dom.window.localStorage.removeItem("console.userKeys.v1");
    await React.act(async () => root.unmount());
    setProviderTransport(null);
    dom.window.close();
  }
});

test("a thrown user-key check shows the network line and stays recheckable", async () => {
  const dom = installDom();
  setProviderTransport(async (path) => {
    if (String(path).includes("credentials")) {
      return new Response(JSON.stringify({
        providers: ["openai", "anthropic", "deepseek", "google"].map((provider) => ({ provider, sharedAvailable: false })),
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new TypeError("network down");
  });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ConsoleProvider } = await import("./console-store");
  const { ConnectionsView } = await import("../components/settings/connections-view");
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await React.act(async () => {
      root.render(
        <ConsoleProvider>
          <ConnectionsView />
        </ConsoleProvider>,
      );
    });
    const input = dom.window.document.querySelector("[data-testid='key-input-openai']");
    assert.ok(input instanceof dom.window.HTMLInputElement);
    await React.act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
      const tracker = (input as HTMLInputElement & { _valueTracker?: { setValue: (value: string) => void } })._valueTracker;
      tracker?.setValue("");
      setter?.call(input, "valid-key-value-1");
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    const save = dom.window.document.querySelector("[data-testid='key-save-openai']");
    assert.ok(save instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      save.click();
    });
    const text = dom.window.document.querySelector("[data-testid='key-card-openai']")?.textContent ?? "";
    assert.match(text, /暂未查通：网络中断。请检查网络后重新查验。/);
    assert.equal(text.includes("查验中"), false);
    const recheck = dom.window.document.querySelector("[data-testid='key-card-openai'] button.recheck");
    assert.ok(recheck instanceof dom.window.HTMLButtonElement);
    assert.equal(recheck.disabled, false);
  } finally {
    dom.window.localStorage.removeItem("console.userKeys.v1");
    await React.act(async () => root.unmount());
    setProviderTransport(null);
    dom.window.close();
  }
});
