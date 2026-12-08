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

export interface CommandRiskAnalysis {
  destructive: boolean;
  isPush: boolean;
  reasons: string[];
}

const SECRET_KEY_RE = /(?:key|token|secret|password|authorization|cookie)/i;

const GIT_GLOBAL_OPTS_WITH_VALUE = new Set([
  "-c",
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--exec-path",
  "--config-env",
  "--list-cmds",
]);

const GH_GLOBAL_OPTS_WITH_VALUE = new Set(["-R", "--repo", "--hostname"]);

const ALWAYS_DESTRUCTIVE_BINS = new Set([
  "sudo",
  "su",
  "runas",
  "chmod",
  "chown",
  "icacls",
  "takeown",
  "format",
  "diskpart",
  "mkfs",
  "dd",
  "shutdown",
  "reboot",
  "poweroff",
  "halt",
  "taskkill",
]);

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

function normalizeBinName(token: string): string {
  const base = token.replace(/^.*[\\/]/, "").toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|ps1)$/i, "");
}

function isEnvAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

/**
 * Splits a shell command line into segments across unquoted control operators
 * (&&, ||, ;, |, &, newlines) and extracts any embedded $(...) or backtick subshells.
 */
function splitShellSegments(command: string): { segments: string[]; embedded: string[]; hasSubshell: boolean } {
  const segments: string[] = [];
  const embedded: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let hasSubshell = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    const next = command[i + 1] ?? "";

    if (!inSingle && ch === "\\" && i + 1 < command.length) {
      current += ch + next;
      i += 1;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      current += ch;
      continue;
    }

    if (!inSingle && ch === "$" && next === "(") {
      hasSubshell = true;
      let depth = 1;
      let j = i + 2;
      let inner = "";
      let sQuote = false;
      let dQuote = false;
      while (j < command.length && depth > 0) {
        const c = command[j]!;
        if (!sQuote && c === "\\" && j + 1 < command.length) {
          inner += c + command[j + 1]!;
          j += 2;
          continue;
        }
        if (!dQuote && c === "'") sQuote = !sQuote;
        else if (!sQuote && c === '"') dQuote = !dQuote;
        else if (!sQuote && !dQuote) {
          if (c === "(") depth += 1;
          else if (c === ")") {
            depth -= 1;
            if (depth === 0) break;
          }
        }
        inner += c;
        j += 1;
      }
      if (inner.trim()) embedded.push(inner.trim());
      current += " ";
      i = j;
      continue;
    }

    if (!inSingle && ch === "`") {
      hasSubshell = true;
      let j = i + 1;
      let inner = "";
      while (j < command.length && command[j] !== "`") {
        if (command[j] === "\\" && j + 1 < command.length) {
          inner += command[j + 1]!;
          j += 2;
          continue;
        }
        inner += command[j]!;
        j += 1;
      }
      if (inner.trim()) embedded.push(inner.trim());
      current += " ";
      i = j;
      continue;
    }

    if (!inSingle && !inDouble) {
      if (ch === "\n" || ch === "\r" || ch === ";") {
        if (current.trim()) segments.push(current.trim());
        current = "";
        continue;
      }
      if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
        if (current.trim()) segments.push(current.trim());
        current = "";
        i += 1;
        continue;
      }
      if (ch === "|" || ch === "&") {
        if (current.trim()) segments.push(current.trim());
        current = "";
        continue;
      }
    }

    current += ch;
  }

  if (current.trim()) segments.push(current.trim());
  return { segments, embedded, hasSubshell };
}

/**
 * Tokenizes a single shell command segment respecting quotes and escapes.
 */
function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (!inSingle && ch === "\\" && i + 1 < segment.length) {
      const next = segment[i + 1]!;
      // Preserve Windows path backslashes unless escaping quotes or whitespace.
      if (next === '"' || next === "'" || next === "\\" || next === " ") {
        cur += next;
        hasToken = true;
        i += 1;
        continue;
      }
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      hasToken = true;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      hasToken = true;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }

  if (hasToken) tokens.push(cur);
  return tokens;
}

function analyzeTokens(
  rawTokens: string[],
  result: CommandRiskAnalysis,
  depth: number,
): void {
  if (rawTokens.length === 0 || depth > 4) return;

  let idx = 0;
  // Strip leading VAR=VALUE environment assignments and shell wrappers.
  while (idx < rawTokens.length) {
    const tok = rawTokens[idx]!;
    if (isEnvAssignment(tok)) {
      idx += 1;
      continue;
    }
    const bin = normalizeBinName(tok);
    if (bin === "sudo" || bin === "su" || bin === "runas") {
      result.destructive = true;
      result.reasons.push(`提权执行 (${bin})`);
      idx += 1;
      while (idx < rawTokens.length && rawTokens[idx]!.startsWith("-")) {
        const flag = rawTokens[idx]!;
        idx += 1;
        if (["-u", "-g", "-p", "-C", "-h"].includes(flag) && idx < rawTokens.length) {
          idx += 1;
        }
      }
      continue;
    }
    if (bin === "env" || bin === "cross-env") {
      idx += 1;
      while (idx < rawTokens.length) {
        const t = rawTokens[idx]!;
        if (t === "-u" && idx + 1 < rawTokens.length) {
          idx += 2;
          continue;
        }
        if (t.startsWith("-") || isEnvAssignment(t)) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (bin === "command" || bin === "nohup" || bin === "time") {
      idx += 1;
      while (idx < rawTokens.length && rawTokens[idx]!.startsWith("-")) idx += 1;
      continue;
    }
    if (bin === "nice") {
      idx += 1;
      if (rawTokens[idx] === "-n" && idx + 1 < rawTokens.length) idx += 2;
      continue;
    }
    if (bin === "timeout") {
      idx += 1;
      while (idx < rawTokens.length && rawTokens[idx]!.startsWith("-")) idx += 1;
      if (idx < rawTokens.length) idx += 1; // duration
      continue;
    }
    break;
  }

  if (idx >= rawTokens.length) return;
  const bin = normalizeBinName(rawTokens[idx]!);
  const args = rawTokens.slice(idx + 1);

  // Recursively inspect nested shell invocations (sh -c, bash -c, cmd /c, powershell -Command).
  if (bin === "sh" || bin === "bash" || bin === "zsh" || bin === "dash") {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (/^-[a-z]*c$/i.test(a) && args[i + 1]) {
        analyzeCommandRecursive(args[i + 1]!, result, depth + 1);
        return;
      }
    }
  }
  if (bin === "cmd") {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!.toLowerCase();
      if ((a === "/c" || a === "/k") && args.length > i + 1) {
        analyzeCommandRecursive(args.slice(i + 1).join(" "), result, depth + 1);
        return;
      }
    }
  }
  if (bin === "powershell" || bin === "pwsh") {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!.toLowerCase();
      if (a === "-enc" || a === "-encodedcommand" || a === "-ec") {
        result.destructive = true;
        result.reasons.push("PowerShell 编码命令");
        return;
      }
      if ((a === "-c" || a === "-command") && args.length > i + 1) {
        analyzeCommandRecursive(args.slice(i + 1).join(" "), result, depth + 1);
        return;
      }
    }
  }

  if (ALWAYS_DESTRUCTIVE_BINS.has(bin)) {
    result.destructive = true;
    result.reasons.push(`高危系统命令 (${bin})`);
    return;
  }

  // Git: skip all global options (including `-C <dir>`, `--git-dir <dir>`, `-c k=v`, etc.)
  // before reading the true subcommand so `git -C repo push` cannot bypass detection.
  if (bin === "git") {
    let g = 0;
    while (g < args.length) {
      const tok = args[g]!;
      if (tok === "--") {
        g += 1;
        break;
      }
      if (GIT_GLOBAL_OPTS_WITH_VALUE.has(tok)) {
        g += 2;
        continue;
      }
      if (tok.startsWith("-")) {
        g += 1;
        continue;
      }
      break;
    }
    const sub = (args[g] ?? "").toLowerCase();
    const subArgs = args.slice(g + 1);
    if (sub === "push") {
      result.destructive = true;
      result.isPush = true;
      result.reasons.push("git push 远程推送");
      return;
    }
    if (sub === "reset" && subArgs.some((a) => a === "--hard" || a === "--merge")) {
      result.destructive = true;
      result.reasons.push("git reset 覆盖工作区");
      return;
    }
    if (
      sub === "clean" &&
      subArgs.some((a) => a === "--force" || /^-[a-z]*f[a-z]*$/i.test(a))
    ) {
      result.destructive = true;
      result.reasons.push("git clean 删除未跟踪文件");
      return;
    }
    if (sub === "branch" && subArgs.some((a) => a === "-D")) {
      result.destructive = true;
      result.reasons.push("git branch -D 强制删分支");
      return;
    }
    if (sub === "tag" && subArgs.some((a) => a === "-d" || a === "--delete")) {
      result.destructive = true;
      result.reasons.push("git tag 删除标签");
      return;
    }
    if (sub === "rebase" || sub === "filter-branch" || sub === "filter-repo") {
      result.destructive = true;
      result.reasons.push(`git ${sub} 重写提交历史`);
      return;
    }
    if (sub === "remote" && ["set-url", "remove", "rm"].includes((subArgs[0] ?? "").toLowerCase())) {
      result.destructive = true;
      result.reasons.push("git remote 修改远端地址");
      return;
    }
    return;
  }

  // GitHub CLI (`gh`): skip global flags such as `-R owner/repo` before reading subcommands.
  if (bin === "gh") {
    let g = 0;
    while (g < args.length) {
      const tok = args[g]!;
      if (GH_GLOBAL_OPTS_WITH_VALUE.has(tok)) {
        g += 2;
        continue;
      }
      if (tok.startsWith("-")) {
        g += 1;
        continue;
      }
      break;
    }
    const sub1 = (args[g] ?? "").toLowerCase();
    const sub2 = (args[g + 1] ?? "").toLowerCase();
    const rest = args.slice(g + 1);
    if (
      (sub1 === "pr" && ["create", "merge", "close", "edit", "comment", "review"].includes(sub2)) ||
      (sub1 === "issue" && ["create", "close", "edit", "comment", "delete"].includes(sub2)) ||
      (sub1 === "release" && ["create", "delete", "upload", "edit"].includes(sub2)) ||
      (sub1 === "repo" && ["create", "delete", "edit", "archive"].includes(sub2))
    ) {
      result.destructive = true;
      result.reasons.push(`gh ${sub1} ${sub2} 远程写操作`);
      return;
    }
    if (sub1 === "api") {
      for (let i = 0; i < rest.length; i += 1) {
        const t = rest[i]!;
        if ((t === "-X" || t === "--method") && rest[i + 1]) {
          const m = rest[i + 1]!.toUpperCase();
          if (m !== "GET" && m !== "HEAD") {
            result.destructive = true;
            result.reasons.push(`gh api ${m}`);
            return;
          }
        }
        if (t === "-f" || t === "-F" || t === "--field" || t === "--raw-field" || t === "--input") {
          result.destructive = true;
          result.reasons.push("gh api 写入载荷");
          return;
        }
      }
    }
    return;
  }

  // Unix / Windows recursive or forced deletion
  if (bin === "rm") {
    const hasRecursiveOrForce = args.some(
      (a) =>
        a === "--recursive" ||
        a === "--force" ||
        (a.startsWith("-") && !a.startsWith("--") && /[rRf]/.test(a.slice(1))),
    );
    if (hasRecursiveOrForce) {
      result.destructive = true;
      result.reasons.push("rm 递归/强制删除");
    }
    return;
  }
  if (bin === "del" || bin === "erase") {
    const hasWindowsDangerFlag = args.some((a) => /^\/[a-z]*[sqf]/i.test(a));
    const hasPsDangerFlag = args.some((a) => /^-(?:recurse|force)$/i.test(a));
    if (hasWindowsDangerFlag || hasPsDangerFlag) {
      result.destructive = true;
      result.reasons.push(`${bin} 强制/递归删除`);
    }
    return;
  }
  if (bin === "rmdir" || bin === "rd") {
    const hasDanger = args.some((a) => /^\/[a-z]*[sq]/i.test(a) || a === "-p" || a === "--ignore-fail-on-non-empty");
    if (hasDanger) {
      result.destructive = true;
      result.reasons.push(`${bin} 删除目录`);
    }
    return;
  }
  if (bin === "remove-item" || bin === "ri") {
    const hasDanger = args.some((a) => /^-(?:recurse|force|r|fo)$/i.test(a));
    if (hasDanger) {
      result.destructive = true;
      result.reasons.push("Remove-Item 递归/强制删除");
    }
    return;
  }

  // HTTP write tools (curl / wget / PowerShell Invoke-RestMethod)
  if (bin === "curl" || bin === "wget") {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if ((a === "-X" || a === "--request") && args[i + 1]) {
        const m = args[i + 1]!.toUpperCase();
        if (m !== "GET" && m !== "HEAD") {
          result.destructive = true;
          result.reasons.push(`${bin} ${m} 外部写入`);
          return;
        }
      }
      if (/^(?:-X|--request=)(?:POST|PUT|PATCH|DELETE)$/i.test(a)) {
        result.destructive = true;
        result.reasons.push(`${bin} 外部写入`);
        return;
      }
      if (
        [
          "-d",
          "--data",
          "--data-raw",
          "--data-binary",
          "--data-urlencode",
          "-F",
          "--form",
          "-T",
          "--upload-file",
          "--post-data",
          "--post-file",
        ].includes(a) ||
        /^--(?:data|data-raw|data-binary|data-urlencode|form|upload-file|post-data|post-file)=/.test(a)
      ) {
        result.destructive = true;
        result.reasons.push(`${bin} 外发数据`);
        return;
      }
    }
    return;
  }

  if (bin === "invoke-restmethod" || bin === "irm" || bin === "invoke-webrequest" || bin === "iwr") {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!.toLowerCase();
      if (a === "-method" && args[i + 1] && /^(?:post|put|patch|delete)$/i.test(args[i + 1]!)) {
        result.destructive = true;
        result.reasons.push("PowerShell HTTP 写入请求");
        return;
      }
      if (a === "-body") {
        result.destructive = true;
        result.reasons.push("PowerShell HTTP 外发载荷");
        return;
      }
    }
    return;
  }

  // Package publish / system service mutations
  if ((bin === "npm" || bin === "pnpm" || bin === "yarn") && args.length > 0) {
    const sub = args[0]!.toLowerCase();
    if (sub === "publish" || sub === "unpublish" || sub === "deprecate") {
      result.destructive = true;
      result.reasons.push(`${bin} ${sub} 外部发布`);
    }
    return;
  }
  if (bin === "reg" && ["delete", "add", "import"].includes((args[0] ?? "").toLowerCase())) {
    result.destructive = true;
    result.reasons.push("修改 Windows 注册表");
    return;
  }
  if (bin === "sc" && ["delete", "stop", "config"].includes((args[0] ?? "").toLowerCase())) {
    result.destructive = true;
    result.reasons.push("修改系统服务");
  }
}

function analyzeCommandRecursive(command: string, result: CommandRiskAnalysis, depth: number): void {
  if (!command.trim() || depth > 4) return;
  const { segments, embedded } = splitShellSegments(command);
  for (const segment of segments) {
    analyzeTokens(tokenizeSegment(segment), result, depth);
  }
  for (const sub of embedded) {
    analyzeCommandRecursive(sub, result, depth + 1);
  }
}

export function analyzeCommandRisk(command: string): CommandRiskAnalysis {
  const result: CommandRiskAnalysis = {
    destructive: false,
    isPush: false,
    reasons: [],
  };
  analyzeCommandRecursive(command, result, 0);
  return result;
}

export function isDestructiveCommand(command: string): boolean {
  return analyzeCommandRisk(command).destructive;
}

export function isGitPushCommand(command: string): boolean {
  return analyzeCommandRisk(command).isPush;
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
      const analysis = analyzeCommandRisk(cmd);
      return {
        risk: "high",
        actionType: analysis.isPush ? "push" : "other",
        title: analysis.destructive ? "执行高危命令" : "执行本机命令",
        summary: `执行命令：${truncateString(cmd || "（空命令）", 140)}`,
        scope: `在工作区目录 ${String(args.cwd ?? ".")} 内执行单条命令`,
        impact: analysis.destructive
          ? `检测到高危操作（${analysis.reasons.join("、") || "删除/推送/系统修改"}），请仔细核对命令后再决定是否放行。`
          : "会在本机工作区启动子进程并读写输出（任意权限模式下均须先过批阅）。",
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
  _options?: { requireCommandApproval?: boolean },
): PermissionEvaluation {
  void _options;
  const details = describeToolAction(toolName, args);

  // Hard security invariant: these actions ALWAYS require explicit user approval
  // regardless of permissionMode (including chat sessions in full_access or delegate).
  if (
    toolName === "ask_user_question" ||
    toolName === "budget_override" ||
    toolName === "merge_dag_branches" ||
    toolName === "run_command"
  ) {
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

  return { decision: "ask", ...details };
}
