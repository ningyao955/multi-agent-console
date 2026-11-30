import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { createRequire } from "node:module";
import { ADD_CUSTOM_WORKER, WORKER_DUTY_HINT, WORKER_NAME_REQUIRED } from "../../lib/ui-terms";
import { resetWizardDraft, updateWizardDraft } from "../../lib/wizard-draft";
import { setProviderTransport } from "../../lib/providers";

const require = createRequire(import.meta.url);
const { AppRouterContext } = require("next/dist/shared/lib/app-router-context.shared-runtime");

function installDom() {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://127.0.0.1:3000/projects/new",
  });
  dom.window.requestAnimationFrame = (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  };
  Object.assign(globalThis, {
    window: dom.window,
    self: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  return dom;
}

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

async function renderWizard() {
  const dom = installDom();
  resetWizardDraft();
  const readyApiModel = {
    provider: "deepseek",
    modelId: "deepseek-flash",
    channel: "api_key" as const,
    credentialRef: "key:deepseek",
    availability: "ok" as const,
    checkedAt: "2026-11-13T00:00:00.000Z",
    checkError: null,
  };
  updateWizardDraft({
    step: 3,
    maxStep: 3,
    name: "译馆",
    goal: "译稿",
    leadName: "宗主",
    leadModel: readyApiModel,
    watchdogModel: readyApiModel,
  });
  setProviderTransport(
    async () => new Response(JSON.stringify({ credentials: [] }), { status: 200, headers: { "content-type": "application/json" } }),
  );
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ConsoleProvider, useConsole } = await import("../../lib/console-store");
  const { ProjectWizard } = await import("./project-wizard");

  function Saved() {
    const { state } = useConsole();
    const worker = state.agents.find((agent) => agent.projectRole === "worker" && agent.name === "译员");
    return <span data-testid="saved-worker" data-name={worker?.name ?? ""} data-duty={worker?.duty ?? ""} />;
  }

  const root = createRoot(dom.window.document.getElementById("root")!);
  await React.act(async () => {
    root.render(
      <AppRouterContext.Provider value={router}>
        <ConsoleProvider>
          <ProjectWizard />
          <Saved />
        </ConsoleProvider>
      </AppRouterContext.Provider>,
    );
  });
  return { dom, React, root };
}

test("custom worker button adds an empty worker and focuses its name", async () => {
  const { dom, React, root } = await renderWizard();
  try {
    const button = [...dom.window.document.querySelectorAll("button")].find((node) => node.textContent === ADD_CUSTOM_WORKER);
    assert.ok(button);
    await React.act(async () => {
      button.click();
    });
    const name = dom.window.document.querySelector("input[name^='worker-name-']");
    const duty = dom.window.document.querySelector("input[name^='worker-duty-']");
    assert.ok(name instanceof dom.window.HTMLInputElement);
    assert.ok(duty instanceof dom.window.HTMLInputElement);
    assert.equal(name.value, "");
    assert.equal(duty.value, "");
    assert.equal(duty.getAttribute("placeholder"), WORKER_DUTY_HINT);
    assert.equal(dom.window.document.activeElement, name);
  } finally {
    await React.act(async () => root.unmount());
    resetWizardDraft();
    setProviderTransport(null);
    dom.window.close();
  }
});

test("an empty custom worker name blocks the next step", async () => {
  const { dom, React, root } = await renderWizard();
  try {
    const button = [...dom.window.document.querySelectorAll("button")].find((node) => node.textContent === ADD_CUSTOM_WORKER);
    assert.ok(button);
    await React.act(async () => {
      button.click();
    });
    const next = [...dom.window.document.querySelectorAll("button")].find((node) => node.textContent === "下一步");
    assert.ok(next);
    await React.act(async () => {
      next.click();
    });
    assert.match(dom.window.document.body.textContent ?? "", new RegExp(WORKER_NAME_REQUIRED));
    assert.equal(dom.window.document.getElementById("wizard-step-title")?.textContent, "加子弟");
  } finally {
    await React.act(async () => root.unmount());
    resetWizardDraft();
    setProviderTransport(null);
    dom.window.close();
  }
});

test("a filled custom worker is saved with its duty", async () => {
  const { dom, React, root } = await renderWizard();
  try {
    const button = [...dom.window.document.querySelectorAll("button")].find((node) => node.textContent === ADD_CUSTOM_WORKER);
    assert.ok(button);
    await React.act(async () => {
      button.click();
    });
    const name = dom.window.document.querySelector("input[name^='worker-name-']");
    const duty = dom.window.document.querySelector("input[name^='worker-duty-']");
    assert.ok(name instanceof dom.window.HTMLInputElement);
    assert.ok(duty instanceof dom.window.HTMLInputElement);
    await React.act(async () => {
      const set = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
      set?.call(name, "译员");
      name.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      name.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      set?.call(duty, "翻译");
      duty.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      duty.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    const next = [...dom.window.document.querySelectorAll("button")].find((node) => node.textContent === "下一步");
    assert.ok(next);
    await React.act(async () => {
      next.click();
    });
    const confirm = [...dom.window.document.querySelectorAll("button")].find((node) => node.textContent === "去确认");
    assert.ok(confirm);
    await React.act(async () => {
      confirm.click();
    });
    const found = dom.window.document.querySelector("[data-testid='found-project']");
    assert.ok(found instanceof dom.window.HTMLButtonElement);
    await React.act(async () => {
      found.click();
    });
    const saved = dom.window.document.querySelector("[data-testid='saved-worker']");
    assert.equal(saved?.getAttribute("data-name"), "译员");
    assert.equal(saved?.getAttribute("data-duty"), "翻译");
  } finally {
    await React.act(async () => root.unmount());
    resetWizardDraft();
    setProviderTransport(null);
    dom.window.close();
  }
});
