import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { createRequire } from "node:module";
import { demoProject, agents, auths, messages, sessions, tasks, users } from "../../lib/fixtures";
import { STORAGE_KEY, snapshotForStorage } from "../../lib/persist";
import { setProviderTransport } from "../../lib/providers";
import type { AuthRequest, Project, Task } from "../../lib/domain";
import { EMPTY_APPROVALS, EMPTY_PROJECTS, EMPTY_TASKS, OPEN_MENU, SCROLL_CUE } from "../../lib/ui-terms";
import { NAV_PANEL_CAP } from "./console-shell";

const require = createRequire(import.meta.url);
const { AppRouterContext } = require("next/dist/shared/lib/app-router-context.shared-runtime");
const { PathnameContext } = require("next/dist/shared/lib/hooks-client-context.shared-runtime");

function installDom(pathname: string) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: `http://127.0.0.1:3000${pathname}`,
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

function baseSnapshot(overrides: { projects?: Project[]; tasks?: Task[]; auths?: AuthRequest[] }) {
  return snapshotForStorage({
    users,
    agents,
    tasks: overrides.tasks ?? [],
    auths: overrides.auths ?? [],
    sessions,
    messages,
    projects: overrides.projects ?? [],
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

function project(id: string, createdAt: string): Project {
  return { ...demoProject, id, name: id, createdAt };
}

function taskRow(id: string, updatedAt: string, projectId: string): Task {
  return { ...tasks[0], id, goal: id, updatedAt, lastReportAt: updatedAt, projectId, status: "active" };
}

function pending(id: string, createdAt: string, projectId: string): AuthRequest {
  return { ...auths[0], id, title: id, createdAt, projectId, state: "pending" };
}

function ids(panel: ParentNode | null) {
  return [...(panel?.querySelectorAll("[data-nav-item]") ?? [])].map((node) => node.getAttribute("data-nav-item"));
}

async function renderShell(pathname: string, snapshot: ReturnType<typeof baseSnapshot> | null) {
  const dom = installDom(pathname);
  if (snapshot) dom.window.localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
  setProviderTransport(
    async () =>
      new Response(
        JSON.stringify({
          providers: ["openai", "anthropic", "deepseek", "google"].map((provider) => ({
            provider,
            sharedAvailable: true,
          })),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  );
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { flushSync } = await import("react-dom");
  const { ConsoleProvider } = await import("../../lib/console-store");
  const { ConsoleShell } = await import("./console-shell");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const tree = (
    <PathnameContext.Provider value={pathname}>
      <AppRouterContext.Provider value={router}>
        <ConsoleProvider>
          <ConsoleShell>
            <p>content</p>
          </ConsoleShell>
        </ConsoleProvider>
      </AppRouterContext.Provider>
    </PathnameContext.Provider>
  );
  return { dom, React, flushSync, root, tree };
}

test("nav panels stay empty of stored rows until hydrate", async () => {
  const { React, flushSync, root, tree, dom } = await renderShell("/projects/project-demo", null);
  try {
    flushSync(() => {
      root.render(tree);
    });
    for (const id of ["p-projects", "p-tasks", "p-approvals"]) {
      const panel = dom.window.document.getElementById(id);
      assert.ok(panel, id);
      assert.ok(panel.querySelector(".load-slot"), `${id} placeholder`);
      assert.equal(panel.querySelector("[data-nav-item]"), null, id);
    }
    assert.equal(dom.window.document.body.textContent?.includes("三席协同"), false);
  } finally {
    await React.act(async () => root.unmount());
    setProviderTransport(null);
    dom.window.close();
  }
});

test("each nav panel renders 0, 1, and cap+1 rows", async () => {
  for (const count of [0, 1, NAV_PANEL_CAP + 1]) {
    const projectId = "p-current";
    const projects = Array.from({ length: count }, (_, index) =>
      project(`p${index + 1}`, `2026-03-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`),
    );
    const taskRows = Array.from({ length: count }, (_, index) =>
      taskRow(`t${index + 1}`, `2026-04-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`, projectId),
    );
    const pendingRows = Array.from({ length: count }, (_, index) =>
      pending(`a${index + 1}`, `2026-05-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`, projectId),
    );
    const { React, root, tree, dom } = await renderShell(
      `/projects/${projectId}`,
      baseSnapshot({ projects, tasks: taskRows, auths: pendingRows }),
    );
    try {
      await React.act(async () => {
        root.render(tree);
      });
      const doc = dom.window.document;
      const projectIds = ids(doc.getElementById("p-projects"));
      const taskIds = ids(doc.getElementById("p-tasks"));
      const authIds = ids(doc.getElementById("p-approvals"));
      if (count === 0) {
        assert.deepEqual(projectIds, []);
        assert.deepEqual(taskIds, []);
        assert.deepEqual(authIds, []);
        assert.match(doc.getElementById("p-projects")?.textContent ?? "", new RegExp(EMPTY_PROJECTS));
        assert.match(doc.getElementById("p-tasks")?.textContent ?? "", new RegExp(EMPTY_TASKS));
        assert.match(doc.getElementById("p-approvals")?.textContent ?? "", new RegExp(EMPTY_APPROVALS));
      } else {
        const shown = Math.min(count, NAV_PANEL_CAP);
        const newest = (prefix: string) => Array.from({ length: shown }, (_, index) => `${prefix}${count - index}`);
        assert.deepEqual(projectIds, newest("p"));
        assert.deepEqual(taskIds, newest("t"));
        assert.deepEqual(authIds, newest("a"));
        const links = [...(doc.getElementById("p-approvals")?.querySelectorAll("a[data-nav-item]") ?? [])];
        assert.deepEqual(
          links.map((link) => link.getAttribute("href")),
          newest("a").map((id) => `/projects/${projectId}/approvals?focus=${id}`),
        );
      }
    } finally {
      await React.act(async () => root.unmount());
      setProviderTransport(null);
      dom.window.close();
    }
  }
});

test("the section link navigates and the chevron toggles the panel", async () => {
  const snapshot = baseSnapshot({
    projects: [project("p1", "2026-03-01T00:00:00.000Z")],
    tasks: [taskRow("t1", "2026-04-01T00:00:00.000Z", "p1")],
    auths: [pending("a1", "2026-05-01T00:00:00.000Z", "p1")],
  });
  const { React, root, tree, dom } = await renderShell("/projects", snapshot);
  try {
    await React.act(async () => {
      root.render(tree);
    });
    const doc = dom.window.document;
    const entry = doc.querySelector(".nav-entry");
    assert.ok(entry);
    const link = entry.querySelector("a.trigger");
    const chevron = entry.querySelector("button.chevron-btn");
    assert.ok(link instanceof dom.window.HTMLAnchorElement);
    assert.ok(chevron instanceof dom.window.HTMLButtonElement);
    assert.equal(link.getAttribute("href"), "/projects");
    assert.equal(link.getAttribute("aria-expanded"), null);
    assert.equal(chevron.getAttribute("aria-expanded"), "false");
    await React.act(async () => {
      link.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    assert.equal(chevron.getAttribute("aria-expanded"), "false");
    await React.act(async () => {
      entry.dispatchEvent(new dom.window.PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    });
    assert.equal(chevron.getAttribute("aria-expanded"), "true");
    await React.act(async () => {
      link.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    assert.equal(chevron.getAttribute("aria-expanded"), "true");
    await React.act(async () => {
      chevron.click();
    });
    assert.equal(chevron.getAttribute("aria-expanded"), "false");
    await React.act(async () => {
      chevron.click();
    });
    assert.equal(chevron.getAttribute("aria-expanded"), "true");
    chevron.focus();
    await React.act(async () => {
      chevron.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    });
    const first = doc.getElementById("p-projects")?.querySelector("a");
    assert.equal(doc.activeElement, first);
    assert.equal(doc.querySelector(".menu-btn")?.getAttribute("aria-label"), OPEN_MENU);
    assert.match(doc.body.textContent ?? "", new RegExp(SCROLL_CUE));
    assert.equal((doc.body.textContent ?? "").includes("scroll down"), false);
    assert.equal((doc.body.textContent ?? "").includes("Open menu"), false);
  } finally {
    await React.act(async () => root.unmount());
    setProviderTransport(null);
    dom.window.close();
  }
});
