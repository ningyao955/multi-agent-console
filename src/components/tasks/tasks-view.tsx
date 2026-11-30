"use client";

import { useEffect, useRef, useState } from "react";
import { SearchIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { EmptyState } from "@/components/console/empty-state";
import { RoleChip } from "@/components/console/role-chip";
import { StatusChip } from "@/components/console/status-chip";
import { TaskDrawer } from "@/components/tasks/task-drawer";
import { DataPlaceholder } from "@/components/console/data-placeholder";
import { useConsole, type TaskFilter } from "@/lib/console-store";
import { STATUS_LABEL, missingTaskFields, type Task, type TaskStatus } from "@/lib/domain";
import { formatStamp } from "@/lib/format";
import { NEW_TASK_SHEET, SEARCH_TASKS, TASK } from "@/lib/ui-terms";
import { useMinWidth } from "@/lib/use-min-width";

const FILTERS: { id: TaskFilter; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "draft", label: STATUS_LABEL.draft },
  { id: "active", label: STATUS_LABEL.active },
  { id: "pending_auth", label: STATUS_LABEL.pending_auth },
  { id: "blocked", label: STATUS_LABEL.blocked },
  { id: "pending_review", label: STATUS_LABEL.pending_review },
  { id: "done", label: STATUS_LABEL.done },
];

const STATUS_RANK: Record<TaskStatus, number> = {
  pending_auth: 0,
  blocked: 1,
  active: 2,
  pending_review: 3,
  draft: 4,
  done: 5,
};

export function TasksView({ projectId }: { projectId: string }) {
  const { state, dispatch, hydrated } = useConsole();
  const wide = useMinWidth(1024);
  const [searchOpen, setSearchOpen] = useState(state.query.length > 0);
  const searchRef = useRef<HTMLInputElement>(null);
  const drawerOpen = state.editing !== null;

  useEffect(() => {
    if (searchOpen) searchRef.current?.focus();
  }, [searchOpen]);

  const tasks = visibleTasks(state, projectId);
  const projectTasks = state.tasks.filter((task) => task.projectId === projectId);

  if (!hydrated) {
    return (
      <div className="page">
        <h1 className="page-title">差事</h1>
        <DataPlaceholder />
      </div>
    );
  }

  return (
    <div className="page">
      <h1 className="page-title">差事</h1>
      <div className="filter-bar">
        <div className="filter-chips" role="group" aria-label="按状态筛选">
          {FILTERS.map((filter) => (
            <button
              key={filter.id}
              type="button"
              className="filter-chip"
              aria-pressed={state.taskFilter === filter.id}
              onClick={() => dispatch({ type: "set-filter", filter: filter.id })}
            >
              {filter.label}
            </button>
          ))}
        </div>
        <div className="filter-side">
          <button
            type="button"
            className="filter-chip"
            aria-pressed={state.mineOnly}
            onClick={() => dispatch({ type: "toggle-mine" })}
          >
            只看我督办
          </button>
          <button
            type="button"
            className="filter-chip"
            aria-pressed={state.activeOnly}
            onClick={() => dispatch({ type: "toggle-active" })}
          >
            办理中
          </button>
          {searchOpen ? (
            <Input
              ref={searchRef}
              id="task-search"
              className="search-pop"
              type="search"
              inputMode="search"
              enterKeyHint="search"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              aria-label="搜索差事"
              placeholder={SEARCH_TASKS}
              value={state.query}
              onChange={(event) =>
                dispatch({ type: "set-query", query: event.target.value })
              }
            />
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label={searchOpen ? "收起搜索" : "搜索差事"}
            aria-expanded={searchOpen}
            aria-controls={searchOpen ? "task-search" : undefined}
            onClick={() => setSearchOpen((open) => !open)}
          >
            <SearchIcon />
          </Button>
        </div>
      </div>
      <div className="task-layout">
        <div className="task-list-wrap" inert={!wide && drawerOpen ? true : undefined}>
          {projectTasks.length === 0 ? (
            <EmptyState
              title={`还没有${TASK}`}
              body="派一道差事。所求、职司、督办、呈交、承办五项齐了才能发令办理。"
              action={{
                label: NEW_TASK_SHEET,
                onClick: () => dispatch({ type: "start-compose", projectId }),
              }}
            />
          ) : tasks.length === 0 ? (
            <EmptyState
              title={`没有符合条件的${TASK}`}
              body="换一个筛选，或清空搜索后再看。"
              action={{
                label: "清空筛选",
                variant: "outline",
                onClick: () => dispatch({ type: "clear-filters" }),
              }}
            />
          ) : (
            <ul className="task-list">
              {tasks.map((task) => (
                <li key={task.id}>
                  <TaskRow
                    task={task}
                    ownerName={
                      state.users.find((user) => user.id === task.ownerId)?.name
                    }
                    selected={state.selectedTaskId === task.id}
                    onSelect={() => dispatch({ type: "select-task", id: task.id })}
                  />
                </li>
              ))}
            </ul>
          )}
        </div>
        <TaskDrawer />
      </div>
    </div>
  );
}

function visibleTasks(
  state: {
    tasks: Task[];
    users: { id: string; name: string }[];
    taskFilter: TaskFilter;
    mineOnly: boolean;
    activeOnly: boolean;
    query: string;
    currentUserId: string;
  },
  projectId: string,
) {
  const query = state.query.trim().toLowerCase();
  return state.tasks
    .filter((task) => task.projectId === projectId)
    .filter((task) => {
      if (state.taskFilter !== "all" && task.status !== state.taskFilter) return false;
      if (state.activeOnly && task.status !== "active") return false;
      if (state.mineOnly && task.ownerId !== state.currentUserId) return false;
      if (!query) return true;
      const owner = state.users.find((user) => user.id === task.ownerId)?.name ?? "";
      const haystack = [
        task.goal,
        owner,
        task.artifact,
        task.role,
        STATUS_LABEL[task.status],
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(query);
    })
    .sort((a, b) => {
      const rank = STATUS_RANK[a.status] - STATUS_RANK[b.status];
      if (rank !== 0) return rank;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
}

function TaskRow({
  task,
  ownerName,
  selected,
  onSelect,
}: {
  task: Task;
  ownerName?: string;
  selected: boolean;
  onSelect: () => void;
}) {
  const missing = missingTaskFields(task);
  return (
    <button
      type="button"
      className="task-row"
      data-parallel={task.parallel ? "true" : "false"}
      aria-pressed={selected}
      onClick={onSelect}
    >
      <span className="marker" aria-hidden="true" />
      <span className="task-main">
        <span className="task-line">
          <StatusChip status={task.status} />
          <span className={`task-goal truncate-1 ${task.goal ? "" : "muted"}`}>
            {task.goal || "未命名任务"}
          </span>
          {task.blockReason ? <span className="t-sm field-error">{task.blockReason}</span> : null}
          {task.role ? <RoleChip role={task.role} /> : null}
          <time className="t-sm muted tabular task-time" dateTime={task.updatedAt}>
            {formatStamp(task.updatedAt)}
          </time>
          {task.status === "pending_auth" ? (
            <span className="pending-tag">待批</span>
          ) : null}
        </span>
        <span className="task-meta">
          {ownerName ? <span>{ownerName}</span> : null}
          {task.artifact ? <span>{task.artifact}</span> : null}
          {task.parallel ? <span>并行</span> : null}
          {missing.length > 0 ? (
            <span className="hint-danger">还缺：{missing.join("、")}</span>
          ) : null}
        </span>
      </span>
    </button>
  );
}
