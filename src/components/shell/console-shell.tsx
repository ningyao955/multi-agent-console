"use client";

import Link from "next/link";
import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { usePathname, useRouter } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { STATUS_LABEL } from "@/lib/domain";
import type { AuthRequest, Project, Task } from "@/lib/domain";
import { useConsole } from "@/lib/console-store";
import { UpdateBanner } from "@/components/shell/update-banner";
import {
  APPROVAL,
  APPROVAL_MODERN,
  BACK_LABEL,
  BACK_TO_PROJECTS,
  BRAND,
  BRAND_MODERN,
  CONNECTIONS,
  CONNECTIONS_MODERN,
  DISPATCH,
  DISPATCH_SHORT,
  EMPTY_APPROVALS,
  EMPTY_PROJECTS,
  EMPTY_TASKS,
  HERO_IMAGE_LABEL,
  MENU_APPROVALS,
  MENU_PROJECTS,
  MENU_TASKS,
  NEW_PROJECT,
  NEW_PROJECT_SHORT,
  OPEN_MENU,
  PROJECT,
  PROJECT_MODERN,
  SCROLL_CUE,
  SEAL,
  SESSION,
  SESSION_MODERN,
  STATUS,
  TASK,
  TASK_MODERN,
  displayBanner,
} from "@/lib/ui-terms";

const PAD = 20;
export const NAV_PANEL_CAP = 6;

type MenuId = "projects" | "tasks" | "approvals";

const MENU_LABEL: Record<MenuId, string> = {
  projects: MENU_PROJECTS,
  tasks: MENU_TASKS,
  approvals: MENU_APPROVALS,
};
type PanelMotion = "active" | "exit-left" | "exit-right";
type Box = { x: string; w: string; h: string };

type NavEntry = {
  id: string;
  href: string;
  label: string;
  sub: string;
  exact: boolean;
  menu?: MenuId;
};

const INITIAL_BOX: Box = { x: "0px", w: "400px", h: "300px" };

function isCurrent(pathname: string, href: string, exact: boolean) {
  return exact ? pathname === href : pathname === href || pathname.startsWith(`${href}/`);
}

function Logo() {
  return (
    <Link href="/projects" className="brand-mark" aria-label={`${BRAND} ${BRAND_MODERN}`}>
      <span className="seal" aria-hidden="true">
        {SEAL}
      </span>
      <span>{BRAND}</span>
      <span className="sr-only">（{BRAND_MODERN}）</span>
    </Link>
  );
}

function Chevron() {
  return (
    <svg className="chev" viewBox="0 0 8 5" aria-hidden="true">
      <path d="M1 1l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function MenuIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2 5.5h12M2 10.5h12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function Pair({ label, sub }: { label: string; sub: string }) {
  return (
    <span className="nav-pair">
      <span>{label}</span>
      <span className="nav-sub">{sub}</span>
    </span>
  );
}

function ProjectItems({
  variant,
  hydrated,
  projects,
}: {
  variant: "drop" | "sheet";
  hydrated: boolean;
  projects: Project[];
}) {
  const itemClass = variant === "drop" ? "dd-item" : "sheet-link";
  return (
    <div className={variant === "drop" ? "dd-list w-projects" : "sheet-list"}>
      {!hydrated ? (
        <>
          <span className="load-slot" />
          <span className="load-slot short" />
        </>
      ) : projects.length === 0 ? (
        <p className="dd-empty" data-empty="projects">
          <strong>{EMPTY_PROJECTS}</strong>
        </p>
      ) : (
        projects.map((project) => (
          <Link key={project.id} href={`/projects/${project.id}/sessions`} className={itemClass} data-nav-item={project.id}>
            <strong className="truncate-1">{project.name}</strong>
            <span className="clamp-2">{project.goal}</span>
          </Link>
        ))
      )}
      <Link href="/projects/new" className={itemClass} data-nav-kind="new">
        <strong>{NEW_PROJECT}</strong>
        <span>{NEW_PROJECT_SHORT}</span>
      </Link>
    </div>
  );
}

function TaskItems({
  variant,
  hydrated,
  tasks,
  href,
}: {
  variant: "drop" | "sheet";
  hydrated: boolean;
  tasks: Task[];
  href: string;
}) {
  const itemClass = variant === "drop" ? "dd-item" : "sheet-link";
  return (
    <div className={variant === "drop" ? "dd-list w-tasks" : "sheet-list"}>
      {!hydrated ? (
        <>
          <span className="load-slot" />
          <span className="load-slot short" />
        </>
      ) : tasks.length === 0 ? (
        <p className="dd-empty" data-empty="tasks">
          <strong>{EMPTY_TASKS}</strong>
        </p>
      ) : (
        tasks.map((task) => (
          <Link key={task.id} href={href} className={itemClass} data-nav-item={task.id}>
            <strong className="clamp-2">{task.goal || TASK}</strong>
            <span>{STATUS_LABEL[task.status]}</span>
          </Link>
        ))
      )}
    </div>
  );
}

function ApprovalItems({
  variant,
  hydrated,
  auths,
  href,
}: {
  variant: "drop" | "sheet";
  hydrated: boolean;
  auths: AuthRequest[];
  href: string;
}) {
  const itemClass = variant === "drop" ? "dd-item" : "sheet-link";
  return (
    <div className={variant === "drop" ? "dd-list w-approvals" : "sheet-list"}>
      {!hydrated ? (
        <>
          <span className="load-slot" />
          <span className="load-slot short" />
        </>
      ) : auths.length === 0 ? (
        <p className="dd-empty" data-empty="approvals">
          <strong>{EMPTY_APPROVALS}</strong>
        </p>
      ) : (
        auths.map((auth) => (
          <Link key={auth.id} href={`${href}?focus=${auth.id}`} className={itemClass} data-nav-item={auth.id}>
            <strong className="truncate-1">{auth.title}</strong>
            <span className="clamp-2">
              {STATUS.pending_auth}
              {auth.summary ? ` · ${auth.summary}` : ""}
            </span>
          </Link>
        ))
      )}
    </div>
  );
}

function PrimaryAction({ projectId }: { projectId: string | null }) {
  const pathname = usePathname();
  const router = useRouter();
  const { dispatch } = useConsole();
  if (projectId) {
    return (
      <button
        type="button"
        className="cta"
        data-testid="new-dispatch"
        onClick={() => {
          dispatch({ type: "start-compose", projectId });
          if (!pathname.endsWith("/tasks")) router.push(`/projects/${projectId}/tasks`);
        }}
      >
        <span className="new-label-full">{DISPATCH}</span>
        <span className="new-label-short">{DISPATCH_SHORT}</span>
      </button>
    );
  }
  return (
    <Link href="/projects/new" className="cta" data-testid="new-project">
      <span className="new-label-full">{NEW_PROJECT}</span>
      <span className="new-label-short">{NEW_PROJECT_SHORT}</span>
    </Link>
  );
}

function StaticHeader() {
  return (
    <header className="header">
      <div className="bar">
        <div className="logo-lockup">
          <Logo />
        </div>
        <nav className="desktop-nav" aria-label="主导航">
          <ul className="links">
            <li>
              <Link href="/projects" className="plain-link">
                <Pair label={PROJECT} sub={PROJECT_MODERN} />
              </Link>
            </li>
            <li>
              <Link href="/settings/connections" className="plain-link">
                <Pair label={CONNECTIONS} sub={CONNECTIONS_MODERN} />
              </Link>
            </li>
          </ul>
        </nav>
        <div className="actions">
          <Link href="/projects/new" className="cta" data-testid="new-project">
            <span className="new-label-full">{NEW_PROJECT}</span>
            <span className="new-label-short">{NEW_PROJECT_SHORT}</span>
          </Link>
          <button type="button" className="menu-btn" aria-label={OPEN_MENU} aria-expanded="false">
            <MenuIcon />
          </button>
        </div>
      </div>
    </header>
  );
}

function DynamicHeader() {
  const pathname = usePathname();
  const { state, hydrated } = useConsole();
  const projectMatch = pathname.match(/^\/projects\/([^/]+)/);
  const rawId = projectMatch?.[1];
  const projectId = rawId && rawId !== "new" ? rawId : null;
  const project = projectId ? state.projects.find((item) => item.id === projectId) : undefined;
  const hero = pathname === "/projects";

  const entries: NavEntry[] = projectId
    ? [
        { id: "projects", href: `/projects/${projectId}`, label: PROJECT, sub: PROJECT_MODERN, exact: true, menu: "projects" },
        { id: "tasks", href: `/projects/${projectId}/tasks`, label: TASK, sub: TASK_MODERN, exact: false, menu: "tasks" },
        { id: "sessions", href: `/projects/${projectId}/sessions`, label: SESSION, sub: SESSION_MODERN, exact: false },
        { id: "approvals", href: `/projects/${projectId}/approvals`, label: APPROVAL, sub: APPROVAL_MODERN, exact: false, menu: "approvals" },
        { id: "connections", href: "/settings/connections", label: CONNECTIONS, sub: CONNECTIONS_MODERN, exact: false },
      ]
    : [
        { id: "projects", href: "/projects", label: PROJECT, sub: PROJECT_MODERN, exact: true, menu: "projects" },
        { id: "connections", href: "/settings/connections", label: CONNECTIONS, sub: CONNECTIONS_MODERN, exact: false },
      ];

  const menuOrder = entries.flatMap((entry) => (entry.menu ? [entry.menu] : []));
  const tasksHref = projectId ? `/projects/${projectId}/tasks` : "/projects";
  const approvalsHref = projectId ? `/projects/${projectId}/approvals` : "/projects";

  const recentProjects = useMemo(() => {
    if (!hydrated) return [];
    return [...state.projects].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, NAV_PANEL_CAP);
  }, [hydrated, state.projects]);

  const taskRows = useMemo(() => {
    if (!hydrated || !projectId) return [];
    return state.tasks
      .filter((task) => task.projectId === projectId)
      .sort((a, b) => {
        const rank = (status: Task["status"]) => (status === "blocked" ? 0 : 1);
        const byBlock = rank(a.status) - rank(b.status);
        if (byBlock !== 0) return byBlock;
        return b.updatedAt.localeCompare(a.updatedAt);
      })
      .slice(0, NAV_PANEL_CAP);
  }, [hydrated, projectId, state.tasks]);

  const pendingApprovals = useMemo(() => {
    if (!hydrated || !projectId) return [];
    return state.auths
      .filter((item) => item.state === "pending" && item.projectId === projectId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [hydrated, projectId, state.auths]);

  const pendingShown = pendingApprovals.slice(0, NAV_PANEL_CAP);
  const pendingCount = pendingApprovals.length;

  const headerRef = useRef<HTMLElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const ddRef = useRef<HTMLDivElement>(null);
  const menuBtnRef = useRef<HTMLButtonElement>(null);
  const linkRefs = useRef<Partial<Record<MenuId, HTMLAnchorElement | null>>>({});
  const chevronRefs = useRef<Partial<Record<MenuId, HTMLButtonElement | null>>>({});
  const panelRefs = useRef<Partial<Record<MenuId, HTMLDivElement | null>>>({});
  const openRef = useRef(false);
  const currentRef = useRef<MenuId | null>(null);
  const closeTimer = useRef<number | null>(null);
  const pathRef = useRef(pathname);

  const [menuOpen, setMenuOpen] = useState(false);
  const [activeMenu, setActiveMenu] = useState<MenuId | null>(null);
  const [instant, setInstant] = useState(false);
  const [snapAll, setSnapAll] = useState(false);
  const [snapId, setSnapId] = useState<MenuId | null>(null);
  const [panelStates, setPanelStates] = useState<Partial<Record<MenuId, PanelMotion>>>({});
  const [box, setBox] = useState<Box>(INITIAL_BOX);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [seenPath, setSeenPath] = useState(pathname);
  if (seenPath !== pathname) {
    setSeenPath(pathname);
    setMenuOpen(false);
    setActiveMenu(null);
    setPanelStates({});
    setInstant(false);
    setSnapAll(false);
    setSnapId(null);
    setSheetOpen(false);
  }

  function clearClose() {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }

  function notePath() {
    if (pathRef.current === pathname) return;
    pathRef.current = pathname;
    openRef.current = false;
    currentRef.current = null;
  }

  function menuIndex(id: MenuId) {
    const nodes = navRef.current?.querySelectorAll<HTMLElement>("[data-menu]");
    if (!nodes) return -1;
    return [...nodes].findIndex((node) => node.getAttribute("data-menu") === id);
  }

  function sheetIsOpen() {
    return menuBtnRef.current?.getAttribute("aria-expanded") === "true";
  }

  function measure(id: MenuId): Box | null {
    const panel = panelRefs.current[id];
    const trigger = linkRefs.current[id];
    const header = headerRef.current;
    const dd = ddRef.current;
    if (!panel || !trigger || !header || !dd) return null;
    const panelWidth = panel.offsetWidth;
    const panelHeight = panel.offsetHeight;
    const triggerRect = trigger.getBoundingClientRect();
    const headerRect = header.getBoundingClientRect();
    const parent = (dd.offsetParent as HTMLElement | null) || header;
    const parentLeft = parent.getBoundingClientRect().left;
    let x = triggerRect.left - PAD;
    const lo = headerRect.left + 12;
    const hi = headerRect.right - panelWidth - 12;
    x = hi >= lo ? Math.min(Math.max(x, lo), hi) : lo;
    x -= parentLeft;
    return {
      x: `${Math.round(x)}px`,
      w: `${Math.ceil(panelWidth)}px`,
      h: `${Math.ceil(panelHeight)}px`,
    };
  }

  function closeMenu() {
    clearClose();
    notePath();
    const prev = currentRef.current;
    openRef.current = false;
    currentRef.current = null;
    flushSync(() => {
      setMenuOpen(false);
      setPanelStates({});
      setActiveMenu(null);
    });
    return prev;
  }

  function openMenu(id: MenuId) {
    clearClose();
    notePath();
    if (currentRef.current === id && openRef.current) return;
    const dd = ddRef.current;
    if (!dd) return;
    const prev = openRef.current ? currentRef.current : null;
    if (!prev) {
      const nextBox = measure(id) ?? INITIAL_BOX;
      flushSync(() => {
        setInstant(true);
        setSnapAll(true);
        setSnapId(null);
        setPanelStates({});
        setBox(nextBox);
        setMenuOpen(false);
      });
      void dd.offsetWidth;
      flushSync(() => {
        setSnapAll(false);
        setMenuOpen(true);
        setPanelStates({ [id]: "active" });
        setActiveMenu(id);
      });
      openRef.current = true;
      currentRef.current = id;
      window.requestAnimationFrame(() => setInstant(false));
      return;
    }
    const dir = menuIndex(id) > menuIndex(prev) ? 1 : -1;
    const exitPrev: PanelMotion = dir > 0 ? "exit-left" : "exit-right";
    const exitNext: PanelMotion = dir > 0 ? "exit-right" : "exit-left";
    flushSync(() => {
      setSnapId(id);
      setPanelStates({ [prev]: exitPrev, [id]: exitNext });
    });
    void dd.offsetWidth;
    const nextBox = measure(id) ?? INITIAL_BOX;
    flushSync(() => {
      setSnapId(null);
      setBox(nextBox);
      setPanelStates({ [prev]: exitPrev, [id]: "active" });
      setActiveMenu(id);
    });
    currentRef.current = id;
  }

  function toggleMenu(id: MenuId) {
    if (currentRef.current === id && openRef.current) closeMenu();
    else openMenu(id);
  }

  function scheduleClose(ms = 140) {
    clearClose();
    closeTimer.current = window.setTimeout(() => {
      closeMenu();
    }, ms);
  }

  const apiRef = useRef<{
    closeMenu: () => MenuId | null;
    measure: (id: MenuId) => Box | null;
    scheduleClose: (ms?: number) => void;
  }>({
    closeMenu: () => null,
    measure: () => null,
    scheduleClose: () => undefined,
  });

  useEffect(() => {
    apiRef.current = { closeMenu, measure, scheduleClose };
  });

  useEffect(() => {
    pathRef.current = pathname;
    openRef.current = false;
    currentRef.current = null;
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, [pathname]);

  useEffect(() => {
    if (!openRef.current || !currentRef.current) return;
    const next = apiRef.current.measure(currentRef.current);
    if (next) setBox(next);
  }, [hydrated, recentProjects.length, taskRows.length, pendingShown.length]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      const prev = currentRef.current;
      const sheetWas = sheetIsOpen();
      if (prev && openRef.current) apiRef.current.closeMenu();
      if (sheetWas) setSheetOpen(false);
      if (prev) chevronRefs.current[prev]?.focus();
      else if (sheetWas) menuBtnRef.current?.focus();
    }
    function onPointerDown(event: PointerEvent) {
      const target = event.target as Node | null;
      if (!target) return;
      if (navRef.current && !navRef.current.contains(target) && openRef.current) {
        apiRef.current.closeMenu();
      }
      if (sheetIsOpen() && headerRef.current && !headerRef.current.contains(target)) {
        setSheetOpen(false);
      }
    }
    function onResize() {
      const id = currentRef.current;
      if (!openRef.current || !id) return;
      const next = apiRef.current.measure(id);
      if (next) setBox(next);
    }
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("resize", onResize);
      if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    };
  }, []);

  function renderItems(menu: MenuId, variant: "drop" | "sheet") {
    if (menu === "projects") {
      return <ProjectItems variant={variant} hydrated={hydrated} projects={recentProjects} />;
    }
    if (menu === "tasks") {
      return <TaskItems variant={variant} hydrated={hydrated} tasks={taskRows} href={tasksHref} />;
    }
    return <ApprovalItems variant={variant} hydrated={hydrated} auths={pendingShown} href={approvalsHref} />;
  }

  return (
    <>
      <header
        className="header"
        id="header"
        ref={headerRef}
        data-in-project={projectId ? "true" : undefined}
      >
        <div className="bar">
          <div className="logo-lockup">
            {!hero ? (
              <Link
                href="/projects"
                className="header-back-btn"
                data-testid="header-back-btn"
                aria-label={BACK_TO_PROJECTS}
              >
                <ArrowLeft size={14} aria-hidden="true" />
                <span>{BACK_LABEL}</span>
              </Link>
            ) : null}
            <Logo />
            {projectId ? (
              hydrated && project ? (
                <span className="brand-project truncate-1">{project.name}</span>
              ) : (
                <span className="brand-project load-slot" aria-hidden="true" />
              )
            ) : null}
          </div>
          <nav
            className="desktop-nav"
            id="nav"
            aria-label="主导航"
            ref={navRef}
            onPointerEnter={() => clearClose()}
            onPointerLeave={(event) => {
              if (event.pointerType === "mouse") scheduleClose();
            }}
            onBlur={(event) => {
              const next = event.relatedTarget;
              if (!(next instanceof Node) || !navRef.current?.contains(next)) scheduleClose(0);
            }}
          >
            <ul className="links">
              {entries.map((entry) => {
                const current = isCurrent(pathname, entry.href, entry.exact);
                if (!entry.menu) {
                  return (
                    <li key={entry.id}>
                      <Link
                        href={entry.href}
                        className="plain-link"
                        aria-current={current ? "page" : undefined}
                        onPointerEnter={(event) => {
                          if (event.pointerType === "mouse") scheduleClose(60);
                        }}
                      >
                        <Pair label={entry.label} sub={entry.sub} />
                      </Link>
                    </li>
                  );
                }
                const menu = entry.menu;
                const menuIsOpen = menuOpen && activeMenu === menu;
                return (
                  <li
                    key={entry.id}
                    className="nav-entry"
                    onPointerEnter={(event) => {
                      if (event.pointerType === "mouse") openMenu(menu);
                    }}
                  >
                    <Link
                      href={entry.href}
                      className="trigger"
                      aria-current={current ? "page" : undefined}
                      ref={(node) => {
                        linkRefs.current[menu] = node;
                      }}
                    >
                      <Pair label={entry.label} sub={entry.sub} />
                      {menu === "approvals" && pendingCount > 0 ? (
                        <span className="nav-badge">
                          <span className="tabular">{pendingCount}</span>
                          <span className="sr-only">{STATUS.pending_auth}</span>
                        </span>
                      ) : null}
                    </Link>
                    <button
                      type="button"
                      className="chevron-btn"
                      data-menu={menu}
                      aria-expanded={menuIsOpen}
                      aria-controls={`p-${menu}`}
                      aria-label={MENU_LABEL[menu]}
                      ref={(node) => {
                        chevronRefs.current[menu] = node;
                      }}
                      onClick={() => toggleMenu(menu)}
                      onKeyDown={(event) => {
                        if (event.key !== "Tab" || event.shiftKey || !menuIsOpen) return;
                        const first = panelRefs.current[menu]?.querySelector("a");
                        if (!(first instanceof HTMLElement)) return;
                        event.preventDefault();
                        first.focus();
                      }}
                    >
                      <Chevron />
                    </button>
                  </li>
                );
              })}
            </ul>
            <div
              className={`dd${menuOpen ? " open" : ""}${instant ? " instant" : ""}${snapAll ? " snap" : ""}`}
              id="dd"
              ref={ddRef}
              style={{ ["--x" as string]: box.x, ["--w" as string]: box.w, ["--h" as string]: box.h }}
            >
              {menuOrder.map((menu) => (
                <div
                  key={menu}
                  id={`p-${menu}`}
                  className={`panel${snapAll || snapId === menu ? " snap" : ""}`}
                  data-panel={menu}
                  data-state={panelStates[menu]}
                  ref={(node) => {
                    panelRefs.current[menu] = node;
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "Tab" || !event.shiftKey) return;
                    const first = event.currentTarget.querySelector("a");
                    if (event.target !== first) return;
                    event.preventDefault();
                    chevronRefs.current[menu]?.focus();
                  }}
                >
                  {renderItems(menu, "drop")}
                </div>
              ))}
            </div>
          </nav>
          <div className="actions">
            <PrimaryAction projectId={projectId} />
            <button
              type="button"
              className="menu-btn"
              aria-label={OPEN_MENU}
              aria-expanded={sheetOpen}
              ref={menuBtnRef}
              onClick={() => {
                if (openRef.current) closeMenu();
                setSheetOpen((open) => !open);
              }}
            >
              <MenuIcon />
            </button>
          </div>
        </div>
        <div className={`sheet${sheetOpen ? " open" : ""}`} id="sheet">
          {entries.map((entry) => (
            <div key={entry.id}>
              <h3>
                {entry.label}
                <span className="sr-only">{entry.sub}</span>
              </h3>
              <Link href={entry.href} className="sheet-link" onClick={() => setSheetOpen(false)}>
                <Pair label={entry.label} sub={entry.sub} />
              </Link>
              {entry.menu ? (
                <div onClick={() => setSheetOpen(false)}>{renderItems(entry.menu, "sheet")}</div>
              ) : null}
            </div>
          ))}
        </div>
      </header>
      {hero ? (
        <section className="hero" aria-label={BRAND}>
          <div
            className="hero-bg"
            role="img"
            aria-label={HERO_IMAGE_LABEL}
          />
          <div className="scroll-cue" aria-hidden="true">
            <span>{SCROLL_CUE}</span>
          </div>
        </section>
      ) : null}
      {state.consoleBanner ? (
        <p className="banner" role="status">
          {displayBanner(state.consoleBanner)}
        </p>
      ) : null}
    </>
  );
}

export function ConsoleShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="console">
      <a className="skip" href="#content">
        跳到内容
      </a>
      <Suspense fallback={<StaticHeader />}>
        <DynamicHeader />
      </Suspense>
      <UpdateBanner />
      <main id="content" className="console-main">
        {children}
      </main>
    </div>
  );
}
