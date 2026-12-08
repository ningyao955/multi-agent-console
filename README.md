# Yishitang (`multi-agent-console`)

> [English](#yishitang-multi-agent-console) · [中文说明](#议事堂multi-agent-console)

**Local-first multi-agent desktop command console** built with Electron, Next.js, and a local `127.0.0.1` Node.js Harness. Coordinate a Lead agent (`宗主`) and multiple specialized Worker agents (`子弟`) in parallel DAG runs, pick a different HTTP API model per agent (including **xAI Grok**, OpenAI, Anthropic, DeepSeek, and Google), isolate tasks in separate Git worktrees, and gate high-risk actions behind explicit human approval.

A pure web deployment mode (e.g., Vercel free tier) is also supported; desktop-only capabilities that require local filesystem/process execution degrade gracefully with a `需桌面版` notice.

![Yishitang Starry Night Home](docs/screenshots/home.jpg)

| Parallel DAG Workspace & Mind-Map Progress | Inline High-Risk Approval Gate |
| --- | --- |
| ![Parallel DAG Workspace](docs/screenshots/workspace-dag.png) | ![Inline Approval Gate](docs/screenshots/approval-gate.png) |

## Download (Windows x64 Desktop App)

- **Windows Installer (recommended, supports in-app auto-updates)**: [Download Yishitang-Setup-0.3.4.exe](https://github.com/ningyao955/multi-agent-console/releases/download/v0.3.4/Yishitang-Setup-0.3.4.exe)
- **All Releases & Portable `.zip`**: [Latest GitHub Release](https://github.com/ningyao955/multi-agent-console/releases/latest)

> **Platform & Code-Signing Notice**: Prebuilt binaries currently target **Windows x64** only (macOS and Linux users can run from source below). Releases are currently **unsigned** (no paid Authenticode code-signing certificate yet): Windows SmartScreen will display a first-run warning (*More info -> Run anyway*), and the built-in auto-updater verifies download integrity against SHA-512 hashes in `latest.yml` (`verifyUpdateCodeSignature: false`) rather than a code-signing certificate.

### Quick Start

1. Run `Yishitang-Setup-0.3.4.exe` (per-user install, no admin privileges required).
2. Open **Connections (`通联`)** and paste your own API keys (BYOK) — keys are encrypted and stored only on your machine under `~/.yishitang`.
3. Create a project (`新立宗门`), assign a model per agent, and chat with the Lead (`宗主`) to run parallel DAG plans with inline approvals.

## Supported Providers & Models (BYOK HTTP API Only)

Yishitang **never wraps local CLI tools** (`claude`, `codex`, `gemini`, etc.). Every model call uses official or compatible HTTP APIs with your own keys:

- **xAI Grok**: `grok-4.7` and `grok-4.3` built into the catalog (plus custom model IDs in Connections), sent directly to `https://api.x.ai/v1`.
- **OpenAI**: `gpt-4.1` (and custom model IDs)
- **Anthropic**: `claude-sonnet` (and custom model IDs)
- **DeepSeek**: `deepseek-flash`, `deepseek-v4-pro` (and custom model IDs)
- **Google**: `gemini-flash` (and custom model IDs)

Each agent (Lead, Workers, Watchdog) can independently select its own provider and model.

## Built-In Repository Monitoring & Automation (Opt-In)

All automated repository-monitoring features are **disabled by default** so nothing runs against your repositories until you explicitly configure them in **Connections (`通联`)**:

1. **GitHub Issue / PR / Comment Poller** (`src/harness/github-poller.ts`):
   - Polls configured `owner/repo` repositories on a timer (minimum 30s) for open Issues, Pull Requests, and new comments.
   - Feeds events into the **Intake Engine** (`src/harness/intake.ts`), which defaults to **Observe Mode (`观察模式`)** — logging `would_accept` decisions without spawning work until you explicitly switch to **Auto Mode (`自动接单`)**. Follow-up comments on the same thread route directly (`followup_direct`) into the existing task.
2. **Per-Task Isolated Workspaces & Git Worktrees** (`src/harness/workspaces.ts`):
   - When the primary workspace is a Git repository, each task and each parallel DAG worker node checks out its own isolated `git worktree` branch (`yishitang/task-*`) under `~/.yishitang/workspaces/`, leaving your main working tree untouched. Outside Git repos, it falls back cleanly to an isolated directory.
   - Parallel DAG branches remain unmerged by default (`autoMerge: false`), and merging into an integration branch always requires explicit approval (`merge_dag_branches`).
3. **Bounded CI Failure Auto-Diagnosis & Self-Healing** (`src/harness/ci-healer.ts`):
   - Disabled by default (`enabled: false`). When enabled in **Connections (`通联`)**, polls failed GitHub Actions runs, retrieves failing job/step log excerpts (redacting tokens), prepares an isolated `yishitang/ci-heal-*` worktree, and caps retries per branch (`maxAutoHealAttempts`, 1–5) before escalating to human review.

## Security Model

- **Encrypted Local Key Vault (Fail-Closed)**:
  - API keys and GitHub tokens are encrypted at rest with **AES-256-GCM** (per-provider AAD preventing ciphertext slot swaps) in `~/.yishitang/keys.json`.
  - The 32-byte master key is protected by the OS secret store: **Windows DPAPI** (`CurrentUser`, stored wrapped in `.master.key`), **macOS Keychain**, or **Linux libsecret (`secret-tool`)**.
  - **Fail-closed**: if OS-backed master key encryption is unavailable or fails, saving keys is **refused** — the app never falls back to writing a plaintext master key to disk, and desktop mode never writes plaintext keys to browser `localStorage`.
- **Non-Bypassable Approval Gates & Command Analysis**:
  - `run_command`, `merge_dag_branches`, `budget_override`, and `ask_user_question` **always** require explicit user approval across all permission modes (`ask`, `auto_edit`, `delegate`, and `full_access` — including chat sessions without a `taskId`).
  - Command risk classification parses shell operators (`&&`, `||`, `;`, `|`, subshells, nested `sh -c`/`cmd /c`/`powershell -c`) and tokenizes flags so obfuscated commands like `git -C repo push` or `git --git-dir=... reset --hard` are accurately flagged as high-risk / `push`.
- **SSRF-Protected `web_fetch`**:
  - Uses manual redirect handling (up to 5 hops) and validates every initial URL, redirect target, IPv4/IPv6-mapped IPv4 literal (`::ffff:127.0.0.1`), CGNAT/link-local/loopback range, and DNS-resolved IP address before making a request.
- **Authenticated Local `127.0.0.1` Harness API**:
  - Every Harness instance requires a per-launch cryptographic Bearer token (`Authorization: Bearer <token>`) across all operational, approval (`/requests/:id/resolve`), key-vault, turn, and SSE (`/events`) routes.
  - In Electron desktop mode, the main process generates an ephemeral 256-bit token in memory, passes it via environment variable to the supervised Harness process (stripped from all sandboxed `run_command` child environments), and delivers it solely to the trusted local renderer via Electron IPC — never written to disk or command-line arguments. Other local processes on `127.0.0.1` receive `401 Unauthorized` and cannot approve pending requests.

## Run & Build from Source

Requires **Node.js 22+**.

```bash
npm install

# Run tests, typecheck, and lint
npm test
npx tsc --noEmit
npm run lint

# Build Electron desktop app (Windows)
npm run electron:build:installer   # release/Yishitang-Setup-0.3.4.exe
npm run electron:build:zip         # release/Yishitang-0.3.4-win-x64.zip
npm run electron:build:dir         # release/win-unpacked/Yishitang.exe

# Run Electron desktop app in dev mode (auto-manages Harness + Bearer token)
npm run electron:dev
```

### Headless Harness / Web Dev Mode

> Note: This repository is marked `"private": true` and is not published to the public npm registry. Run the local scripts below from a cloned copy instead of `npx yishitang`.

```bash
# Start standalone local Harness (default 127.0.0.1:3141)
YISHITANG_HARNESS_TOKEN=dev-local-token npm run harness
# Or with external watchdog supervisor:
YISHITANG_HARNESS_TOKEN=dev-local-token npm run harness:supervised
# Or via node after `npm run electron:prepare`:
YISHITANG_HARNESS_TOKEN=dev-local-token node bin/yishitang.mjs serve

# Start Next.js web UI (127.0.0.1:3000) connected to the dev Harness
NEXT_PUBLIC_HARNESS_TOKEN=dev-local-token npm run dev

# Production web build (Vercel compatible)
npm run build
npm start
```

---

# 议事堂（multi-agent-console）

本地优先的多 Agent 桌面指挥台（Electron + Next.js + 本机 `127.0.0.1` Node Harness），同时兼容纯网页版部署（如 Vercel 免费版；网页版中依赖本机文件系统与进程执行的功能会自动降级提示「需桌面版」）。

## 快速下载（Windows x64 桌面版）

- **推荐下载安装版（免解压、支持应用内自动更新）**：[下载 Yishitang-Setup-0.3.4.exe](https://github.com/ningyao955/multi-agent-console/releases/download/v0.3.4/Yishitang-Setup-0.3.4.exe)
- **查看全部版本 / 便携绿色压缩包**：[Releases 最新版本页](https://github.com/ningyao955/multi-agent-console/releases/latest)

> **平台与代码签名说明**：当前预编译安装包仅提供 **Windows x64** 版本（macOS / Linux 可从源码运行）。目前安装包**尚未配置商业代码签名证书**：首次安装可能弹出 Windows SmartScreen 提示（点「更多信息 → 仍要运行」），且应用内自动更新当前通过 `latest.yml` 中的 **SHA-512 校验码**核对文件完整性，未开启 Authenticode 签名校验（`verifyUpdateCodeSignature: false`）。

1. 双击 `.exe` 即可安装（当前用户目录安装，无需管理员权限）。
2. 打开软件进入顶部 **「通联」**，填入自己的模型 API Key（OpenAI / Anthropic / DeepSeek / Google / **xAI Grok**），密钥经加密仅保存在本机 `~/.yishitang/keys.json`。
3. 后续发布新版时，桌面版顶部会自动提示更新，升级时自动保留全部本地宗门、历史记录与密钥。

## 支持的模型与服务商（纯 HTTP API · BYOK）

- **零本机 CLI 接入**：不调用 `claude` / `codex` / `gemini` 等本机命令行工具；所有模型调用一律直连官方或兼容 HTTP API，使用你自己的密钥。
- **内置目录与 xAI Grok 支持**：支持 GPT-4.1、Claude Sonnet、DeepSeek Flash、DeepSeek V4 Pro、Gemini Flash，以及 **xAI 的 Grok 4.7（`grok-4.7`）和 Grok 4.3（`grok-4.3`）**（固定请求 `https://api.x.ai/v1`）。其他对话模型可在「通联」页「手填 modelId」中验证使用。每位门人（宗主、各子弟、护法）均可独立选择不同模型。

## 仓库监测与自动化能力（默认关闭，按需开启）

以下三项仓库自动化能力已内置在桌面版 Harness 中，**默认全部关闭**，需在顶部 **「通联」** 页面显式配置后启用：

1. **GitHub Issue / PR / 评论自动轮询**（`src/harness/github-poller.ts`）：
   - 定时拉取指定 `owner/repo` 的新 Issue、PR 与评论，送入 **接单观察引擎**（`src/harness/intake.ts`）。
   - 接单引擎默认处于 **「观察模式」**（仅记录「本来会接」而不擅自开单），确认过滤规则无误后可在「通联」页切为 **「自动接单」**；同一话题（`threadKey`）的后续评论会自动直通回原差事。
2. **每笔差事独立工作区与 Git Worktree 分支隔离**（`src/harness/workspaces.ts`）：
   - 主工作区为 Git 仓库时，每张差事及并行 DAG 中的每个子弟节点会自动检出独立 `git worktree` 分支（`yishitang/task-*`），不弄脏主目录；非 Git 目录自动回退为独立文件夹。
   - 并行 DAG 默认关闭自动合并（`autoMerge: false`），所有分支合并前必须经用户批阅（`merge_dag_branches`）。
3. **CI 失败自动诊断与限次自愈**（`src/harness/ci-healer.ts`）：
   - 默认关闭（`enabled: false`）。开启并填入监控仓库后，会自动轮询失败的 GitHub Actions 运行记录、拉取失败步骤日志尾部（自动脱敏 Token）、在隔离 `yishitang/ci-heal-*` 工作区发起限次修复（每分支上限 1–5 次），触达上限立即停止并升级人工拍板。

## 安全机制

1. **本地加密密钥库（失败即拒、绝不退回明文）**：
   - API Key 与 GitHub Token 本体使用 **AES-256-GCM**（按服务商槽位绑定 AAD 防替换）加密存于 `~/.yishitang/keys.json`。
   - 32 字节主密钥由操作系统凭据保护封装：**Windows 使用 DPAPI**（`CurrentUser`，密文存于 `.master.key`），**macOS 使用钥匙串（Keychain）**，**Linux 使用 libsecret（`secret-tool`）**。
   - 若系统主密钥加密失败或不可用，直接**拒绝保存**，绝不将明文主密钥写入磁盘，桌面版也不写浏览器 `localStorage`。
2. **审批边界与命令解析**：
   - 无论当前处于「询问」「自动接受编辑」「代我批准」还是「完全访问」（包括不关联差事的纯聊天轮次），**执行本机命令（`run_command`）、DAG 分支合并（`merge_dag_branches`）、预算熔断（`budget_override`）与结构化拍板（`ask_user_question`）一律强制经过批阅**。
   - 高危命令识别采用 Shell 分段分词与参数解析，可穿透 `git -C repo push`、`git --git-dir=... reset --hard`、子命令管道与嵌套 Shell 包装，不再依赖脆弱的简单正则。
3. **网页抓取防 SSRF（含重定向与 DNS 校验）**：
   - `web_fetch` 禁用自动重定向（`redirect: "manual"`，最多 5 跳），在每跳发起前严格校验协议、主机名、IPv4/IPv6 映射内网段（如 `::ffff:127.0.0.1`、`169.254.169.254`、`100.64.0.0/10`）以及 DNS 解析结果。
4. **本机 Harness 接口令牌鉴权**：
   - 每次启动本机 `127.0.0.1` Harness 都会要求携带 **Bearer Token**（`Authorization: Bearer <token>`）才能访问所有操作、批阅（`/requests/:id/resolve`）、密钥、轮次及 SSE 事件流接口。
   - Electron 桌面版在启动时于内存中生成 256 位一次性随机令牌，仅经环境变量传给受监护的 Harness 进程（且从 `run_command` 子进程沙箱中彻底剔除），并仅通过 Electron IPC 注入受信任的本机渲染进程，不落盘、不进命令行参数；本机其他程序调用后台接口一律返回 `401`，无法代你批准待批阅操作。

## 从源码运行与打包

需要 **Node.js 22+**。

### 1. 桌面版（Electron）

```bash
npm install

# 产出 Windows 单文件安装包：release/Yishitang-Setup-0.3.4.exe
npm run electron:build:installer

# 产出绿色目录版 + 便携压缩包：release/Yishitang-0.3.4-win-x64.zip
npm run electron:build:zip

# 仅产出绿色目录版：release/win-unpacked/Yishitang.exe
npm run electron:build:dir

# 本地开发模式直接启动 Electron 桌面端（自动拉起 Harness 并注入会话令牌）
npm run electron:dev
```

### 2. 无头常驻服务与本地开发（克隆目录运行）

> 说明：本仓库 `package.json` 为 `"private": true`，未发布到公共 npm，请勿使用 `npx yishitang serve`，请在克隆后的项目目录运行以下命令：

```bash
# 启动本机 Harness（默认 127.0.0.1:3141；需显式指定令牌供本地开发页面连接）
YISHITANG_HARNESS_TOKEN=dev-local-token npm run harness

# 带外部看门狗监护启动 Harness
YISHITANG_HARNESS_TOKEN=dev-local-token npm run harness:supervised

# 或在执行 npm run electron:prepare 后直接用 Node 运行入口脚本
YISHITANG_HARNESS_TOKEN=dev-local-token node bin/yishitang.mjs serve
YISHITANG_HARNESS_TOKEN=dev-local-token node bin/yishitang.mjs supervise

# 启动本地 Next.js 前端（http://127.0.0.1:3000）
NEXT_PUBLIC_HARNESS_TOKEN=dev-local-token npm run dev

# 生产构建（兼容 Vercel 免费版）
npm run build
npm start
```

## 测试与校验

```bash
npm test            # 单元测试 + 集成测试 + 场景回归（qa-scenarios.ts）
npx tsc --noEmit    # TypeScript 类型检查
npm run lint        # ESLint 检查
```

## 网页部署与共享密钥说明（可选）

纯网页部署时，每位使用者在「通联」页填写的密钥仅保存在对方浏览器 `localStorage`（`console.userKeys.v1`），请求时经 `X-Console-Key` 透传，服务端用完即弃，不落盘、不写日志。

部署方共享密钥默认关闭；如需在受控环境下启用 `.env.local` 共享密钥，必须显式设置 `CONSOLE_ALLOW_SHARED_KEYS=1` 并通过 `CONSOLE_ALLOWED_HOSTS` 白名单放行非本机 HTTPS 来源：

```bash
CONSOLE_ALLOW_SHARED_KEYS=1
CONSOLE_ALLOWED_HOSTS=console.example.com,console.example.com:8443

CONSOLE_KEY_OPENAI=sk-your-openai-key
CONSOLE_BASEURL_OPENAI=https://api.openai.com/v1
CONSOLE_KIND_OPENAI=openai_compatible

CONSOLE_KEY_DEEPSEEK=sk-your-deepseek-key
CONSOLE_BASEURL_DEEPSEEK=https://api.deepseek.com/v1
CONSOLE_KIND_DEEPSEEK=openai_compatible

CONSOLE_KEY_ANTHROPIC=sk-ant-your-anthropic-key
CONSOLE_BASEURL_ANTHROPIC=https://api.anthropic.com
CONSOLE_KIND_ANTHROPIC=anthropic

CONSOLE_KEY_XAI=xai-your-key
CONSOLE_BASEURL_XAI=https://api.x.ai/v1
CONSOLE_KIND_XAI=openai_compatible
```

> `CONSOLE_KEY_*` 仅用于部署方共享密钥；用户自行填写的密钥不会改用环境变量里的地址（例如 xAI 始终直连 `https://api.x.ai/v1`）。

## 目录结构

- `src/harness/`：本机 Harness 服务（含 Bearer 鉴权）、自研工具与 SSRF 防护、命令解析与权限矩阵、AES-256-GCM + OS 保护密钥库、DAG 调度、GitHub 轮询、CI 自愈、工作区隔离与外部看门狗
- `src/lib/harness/`：前后端共享协议、带鉴权 HTTP/SSE 客户端与 UI 单测
- `electron/` & `scripts/`：Electron 主进程、IPC Preload 桥接、esbuild 打包与 NSIS 钩子脚本
- `bin/yishitang.mjs`：本地 Node 独立启动入口（`node bin/yishitang.mjs serve|supervise`）
- `src/app/` & `src/components/`：宗门、差事、议事、批阅、通联页面与组件
- `src/lib/ui-terms.ts`：统一古风中文文案词典
