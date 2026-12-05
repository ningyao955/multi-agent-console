import type { AuthRequest, PermissionMode, Risk } from "@/lib/domain/types";
import type { ToolName } from "@/lib/harness/protocol";

export interface PermissionEvaluation {
  decision: "allow" | "ask";
  risk: Risk;
  actionType: AuthRequest["actionType"];
  title: string;
  summary: string;
  scope: string;
  impact: string;
}

const DESTRUCTIVE_CMD_PATTERNS = [
  /\brm\s+-[a-z]*r[a-z]*f?\b/i,
  /\bdel\s+\/[a-z]*[sqf]/i,
  /\brmdir\s+\/[sq]/i,
  /\bRemove-Item\b.*-Recurse/i,
  /\bgit\s+push\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bsudo\b/i,
  /\bchmod\b/i,
  /\bchown\b/i,
  /\bformat\b/i,
  /\bshutdown\b/i,
  /\breboot\b/i,
  /\bcurl\b.*\s(?:-X|--request)\s*(?:POST|PUT|PATCH|DELETE)\b/i,
  /\bcurl\b.*(?:-d|--data|--data-raw)\b/i,
  /\bInvoke-RestMethod\b.*-Method\s+(?:Post|Put|Patch|Delete)\b/i,
  /\bgh\s+(?:pr\s+(?:create|merge)|issue\s+create|release\s+create)\b/i,
];

const SECRET_KEY_RE = /(?:key|token|secret|password|authorization|cookie)/i;

function truncateString(value: string, maxLen = 400): string {
  if (value.length <= maxLen) return value;
  return `${value.slice(0, maxLen)}…（已截断，共 ${value.length} 字）`;
}

export function sanitizeArgsPreview(args: Record<string, unknown>): Record<string, unknown> {
  const preview: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (SECRET_KEY_RE.test(key)) {
      preview[key] = "[已脱敏]";
      continue;
    }
    if (typeof value === "string") {
      preview[key] = truncateString(value);
    } else if (Array.isArray(value)) {
      preview[key] = value.slice(0, 12).map((item) =>
        typeof item === "string" ? truncateString(item, 120) : item,
      );
    } else if (value && typeof value === "object") {
      preview[key] = sanitizeArgsPreview(value as Record<string, unknown>);
    } else {
      preview[key] = value;
    }
  }
  return preview;
}

function githubWriteMethod(args: Record<string, unknown>): string {
  const method = typeof args.method === "string" ? args.method.trim().toUpperCase() : "GET";
  return method || "GET";
}

function isDestructiveCommand(command: string): boolean {
  return DESTRUCTIVE_CMD_PATTERNS.some((pattern) => pattern.test(command));
}

function describeToolAction(
  toolName: ToolName,
  args: Record<string, unknown>,
): Pick<PermissionEvaluation, "risk" | "actionType" | "title" | "summary" | "scope" | "impact"> {
  switch (toolName) {
    case "read_file":
      return {
        risk: "low",
        actionType: "other",
        title: "读取工作区文件",
        summary: `读取 ${String(args.path ?? "文件")}`,
        scope: `仅读取工作区内 ${String(args.path ?? "指定文件")}`,
        impact: "只读操作，不改动文件。",
      };
    case "list_dir":
      return {
        risk: "low",
        actionType: "other",
        title: "列出工作区目录",
        summary: `浏览 ${String(args.path ?? ".")}`,
        scope: `仅列出工作区内 ${String(args.path ?? ".")} 目录`,
        impact: "只读操作，不改动文件。",
      };
    case "delegate_task":
      return {
        risk: "low",
        actionType: "other",
        title: "宗主派活给子弟",
        summary: `委派「${String(args.goal ?? "子任务")}」给 ${String(args.workerId ?? "子弟")}`,
        scope: "仅在宗门内部委派，子弟汇报回宗主。",
        impact: "子弟执行高危工具时仍受各自权限控制。",
      };
    case "dispatch_parallel_plan": {
      const nodeCount = Array.isArray(args.nodes) ? args.nodes.length : 0;
      return {
        risk: "low",
        actionType: "other",
        title: "宗主发起并行 DAG 调度",
        summary: `并行协作计划「${String(args.title ?? "并行差事")}」（${nodeCount} 个节点）`,
        scope: "多位子弟将在各自独立 worktree 中并发执行，高危工具调用仍逐项受权限矩阵控制。",
        impact: "默认仅保留各子弟独立分支，合并至集成分支前必须经用户批阅确认。",
      };
    }
    case "merge_dag_branches": {
      const branches = Array.isArray(args.branches)
        ? args.branches.map((b) => String(b)).filter(Boolean)
        : [];
      const targetBranch = String(args.targetIntegrationBranch ?? `yishitang/dag-${String(args.dagId ?? "")}`);
      return {
        risk: "high",
        actionType: "merge",
        title: "合并并行子弟分支",
        summary: `将 ${branches.length} 条分支（${truncateString(branches.join(", ") || "无", 120)}）合并至集成分支 ${targetBranch}`,
        scope: `隔离集成分支 ${targetBranch}（不直接改动主工作区检出目录）`,
        impact: "将在隔离工作区执行 git merge --no-ff；请先核对各子弟分支改动后再决定是否放行。",
      };
    }
    case "budget_override":
      return {
        risk: "medium",
        actionType: "other",
        title: "运行时成本熔断待拍板",
        summary: truncateString(String(args.reason ?? "Token 用量已达预设上限"), 160),
        scope: `预算范围：${String(args.scope ?? "turn")}（当前 ${String(args.spent ?? 0)} / 上限 ${String(args.limit ?? 0)} tokens）`,
        impact: "放行将追加本次配额并继续调用大模型；驳回会立刻停止本轮以避免继续计费。",
      };
    case "write_file":
      return {
        risk: "high",
        actionType: "other",
        title: "写入工作区文件",
        summary: `写入文件 ${String(args.path ?? "（未指定路径）")}`,
        scope: `仅写入工作区内路径 ${String(args.path ?? "")}`,
        impact: "会创建或覆盖工作区内的目标文件。",
      };
    case "edit_file":
      return {
        risk: "high",
        actionType: "other",
        title: "修改工作区文件",
        summary: `编辑文件 ${String(args.path ?? "（未指定路径）")}`,
        scope: `仅替换 ${String(args.path ?? "")} 中指定片段`,
        impact: "会改写工作区内的已有文件内容。",
      };
    case "run_command": {
      const cmd = String(args.command ?? "").trim();
      const destructive = isDestructiveCommand(cmd);
      const isPush = /\bgit\s+push\b/i.test(cmd);
      return {
        risk: "high",
        actionType: isPush ? "push" : "other",
        title: destructive ? "执行高危命令" : "执行本机命令",
        summary: `执行命令：${truncateString(cmd || "（空命令）", 140)}`,
        scope: `在工作区目录 ${String(args.cwd ?? ".")} 内执行单条命令`,
        impact: destructive
          ? "命令可能删除数据、更改权限或向外部推送。"
          : "会在本机工作区启动子进程并读写输出。",
      };
    }
    case "web_fetch":
      return {
        risk: "medium",
        actionType: "other",
        title: "抓取外部网页",
        summary: `请求网页 ${truncateString(String(args.url ?? ""), 140)}`,
        scope: `仅 GET 抓取 ${String(args.url ?? "")}`,
        impact: "会向外部主机发起只读 HTTP 请求。",
      };
    case "github_api": {
      const method = githubWriteMethod(args);
      const endpoint = String(args.endpoint ?? "/");
      if (method === "GET") {
        return {
          risk: "medium",
          actionType: "other",
          title: "读取 GitHub 接口",
          summary: `GET ${endpoint}`,
          scope: `只读调用 GitHub API ${endpoint}`,
          impact: "会向 api.github.com 发起只读请求。",
        };
      }
      const isMerge = /\/merge(?:$|\?)/i.test(endpoint);
      return {
        risk: "high",
        actionType: isMerge ? "merge" : "send",
        title: "调用 GitHub 写入接口",
        summary: `${method} ${endpoint}`,
        scope: `向 GitHub API 发起 ${method} ${endpoint}`,
        impact: "会修改远程 GitHub 仓库或议题/PR 状态，发出后不可撤回。",
      };
    }
    case "ask_user_question":
      return {
        risk: "low",
        actionType: "other",
        title: "需要你拍板",
        summary: truncateString(String(args.question ?? "请确认下一步选择"), 140),
        scope: "仅回答结构化问题，不直接执行外部写操作。",
        impact: "你的选择会回传给门人作为下一步依据。",
      };
  }
}

export function evaluatePermission(
  toolName: ToolName,
  args: Record<string, unknown>,
  mode: PermissionMode,
  options?: { requireCommandApproval?: boolean },
): PermissionEvaluation {
  const details = describeToolAction(toolName, args);

  if (
    toolName === "ask_user_question" ||
    toolName === "budget_override" ||
    toolName === "merge_dag_branches"
  ) {
    return { decision: "ask", ...details };
  }

  if (toolName === "run_command" && options?.requireCommandApproval) {
    return { decision: "ask", ...details };
  }

  if (mode === "full_access") {
    return { decision: "allow", ...details };
  }

  if (
    toolName === "read_file" ||
    toolName === "list_dir" ||
    toolName === "delegate_task" ||
    toolName === "dispatch_parallel_plan"
  ) {
    return { decision: "allow", ...details };
  }

  if (toolName === "write_file" || toolName === "edit_file") {
    return {
      decision: mode === "auto_edit" || mode === "delegate" ? "allow" : "ask",
      ...details,
    };
  }

  if (toolName === "web_fetch") {
    return {
      decision: mode === "delegate" ? "allow" : "ask",
      ...details,
    };
  }

  if (toolName === "github_api") {
    const method = githubWriteMethod(args);
    if (method === "GET") {
      return {
        decision: mode === "delegate" ? "allow" : "ask",
        ...details,
      };
    }
    return { decision: "ask", ...details };
  }

  if (toolName === "run_command") {
    if (mode === "delegate") {
      const cmd = String(args.command ?? "");
      return {
        decision: isDestructiveCommand(cmd) ? "ask" : "allow",
        ...details,
      };
    }
    return { decision: "ask", ...details };
  }

  return { decision: "ask", ...details };
}
