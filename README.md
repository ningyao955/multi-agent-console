# 议事堂（multi-agent-console）

本地优先的多 Agent 桌面指挥台（Electron + Next.js + 本机 `127.0.0.1` Node Harness），同时兼容纯网页版部署（如 Vercel 免费版，网页版中依赖本机引擎的能力会降级提示「需桌面版」）。

## 快速下载（Windows 桌面版，免解压）

- **推荐直接下载安装版（免解压、支持应用内自动更新）**：[下载 Yishitang-Setup-0.2.1.exe](https://github.com/ningyao955/multi-agent-console/releases/download/v0.2.1/Yishitang-Setup-0.2.1.exe)
- **查看全部版本 / 绿色解压版**：[Releases 最新版本页](https://github.com/ningyao955/multi-agent-console/releases/latest)

1. 下载 `.exe` 后直接双击安装（无需管理员权限，无需解压；首次运行如遇 Windows SmartScreen 提示，点「更多信息 → 仍要运行」）。
2. 打开软件点顶部「通联」，填入你自己的模型 API Key（DeepSeek / OpenAI / Anthropic / Google / xAI），数据与密钥只保存在本机 `~/.yishitang`。
3. 后续发布新版本时，软件顶部会自动弹出更新提示，点击即可一键升级并保留全部本地数据。

## 核心原则

- **零本机 CLI 接入**：不调用 `claude` / `codex` / `gemini` 等本机命令行工具；所有模型调用一律走官方或兼容 HTTP API，使用用户自行填写的密钥（BYOK）。
- **内置工具由 Harness 自实现**：`read_file`、`list_dir`、`write_file`、`edit_file`、`run_command`、`web_fetch`、`github_api`、`delegate_task`、`ask_user_question`。
- **密钥不离本机**：桌面版保存在 `~/.yishitang/keys.json`（纯网页版留在浏览器 `localStorage`），不上传、不打印、不写入日志、SSE 或 NDJSON。
- **保留古风中文文案与宗门预设**：`宗主 / 子弟 / 护法 / 差事 / 批阅` 统一维护在 `src/lib/ui-terms.ts`，保留 6 个子弟预设与「加自定义子弟」流程。

## 架构概览

1. **两段进程**：
   - 前端沿用 Next.js / React 页面，只负责发送 HTTP 命令与订阅统一 SSE 事件流（`item.started` / `request.opened` / `request.resolved` / `turn.completed`）。
   - 本机 `127.0.0.1:3141` 运行常驻 Node Harness，承担模型工具循环（支持暂停 / 继续 / 中止）、权限代理与会话 NDJSON 落盘。
2. **权限代理与授权分级**：
   - 支持四级授权：`询问` / `自动接受编辑` / `代我批准` / `完全访问`，可按子弟或按会话独立配置。
   - 高危工具（写文件、执行命令、对外写入等）先在「批阅」页弹出批阅卡，批准后执行，拒绝即停。
   - 宗主通过 `delegate_task` 向子弟派活时自动透传授权分级，完成后回报宗主收件箱。
3. **本地文件存储（`~/.yishitang`）**：
   - `state.json`、`keys.json`、`meta.json`、`sessions/*.ndjson`、`workspaces/<taskId>/`、`intake-policy.json`、`thread-routes.json`、`intake-log.ndjson`、`supervisor-status.json`、`external-watchdog.ndjson`。
   - 在「通联」页提供旧浏览器 `localStorage` 数据与密钥一键导入。
4. **Super-agent 五项能力**：
   - **先观察再接单**：默认处于「观察模式」，仅记录「本来会接」而不擅自开单；可在「通联」页切换为「自动接单」。
   - **差事授权范围与结构化拍板**：自动接单的差事附带 `authorizationEnvelope`（依据规则版本、授权原因、允许上限）；需要拍板时通过 `ask_user_question` 以结构化选项卡片询问。
   - **同话题后续消息直通**：相同 `threadKey` 的后续消息跳过规则重评，直接送入原差事。
   - **工作目录隔离**：每张差事分配独立工作目录 `~/.yishitang/workspaces/<safeTaskId>`；在独立工作区内执行 `run_command` 即使在 `full_access` 下也强制走批阅。
   - **外部看门狗监护**：`HarnessSupervisor` 作为独立监护进程监控 Harness 存活与运行中轮次卡死（自动重启 / 中止卡死轮次，且保留待批阅轮次不误杀），与宗门内「护法」规则巡查互不干扰。

## 快速运行

### 1. 桌面版（Electron）

```bash
npm install
# 产出绿色目录版：release/win-unpacked/Yishitang.exe
npm run electron:build:dir

# 产出绿色目录版 + 便携压缩包：release/Yishitang-0.1.0-win-x64.zip
npm run electron:build:zip
```

直接双击 `release/win-unpacked/Yishitang.exe` 即可启动桌面应用（自动拉起外部看门狗 + 本机 Harness + 内嵌 Next.js 界面服务）。

### 2. 常驻服务模式（无头 / 常开机器）

```bash
# 仅启动本机 Harness（默认 127.0.0.1:3141）
npx yishitang serve
# 或开发源码目录：
npm run harness

# 带外部看门狗监护启动 Harness
npx yishitang supervise
# 或开发源码目录：
npm run harness:supervised
```

### 3. 本地开发与网页版（Vercel 兼容）

开发服务与生产服务默认只绑定本机 `127.0.0.1`：

```bash
npm run dev      # http://127.0.0.1:3000
npm run build    # Next.js 生产构建（Vercel 兼容）
npm start
```

在纯网页部署环境中，未连接本机 `127.0.0.1` Harness 的桌面独占能力（工具循环、本地文件存储、入站接单、外部监护）会自动显示「需桌面版」。

## 测试与校验

```bash
npm test            # 单元测试 + 场景回归（qa-scenarios.ts）
npx tsc --noEmit    # TypeScript 类型检查
npm run lint        # ESLint 检查
```

## API Key 与共享密钥说明（网页部署）

每位使用者在「通联」页填写自己的密钥。桌面版保存在 `~/.yishitang/keys.json`；网页版留在浏览器 `localStorage`（`console.userKeys.v1`），请求时通过 `X-Console-Key` 发送，服务端用完即弃，不写入磁盘、日志或响应。不要加 `NEXT_PUBLIC_` 前缀，也不要写进 `next.config` 的 `env`。

部署方的共享密钥默认关闭。如需在受控环境中启用 `.env.local` 共享密钥，需显式配置并重启服务：

```bash
CONSOLE_ALLOW_SHARED_KEYS=1
```

非本机访问需通过 `CONSOLE_ALLOWED_HOSTS`（逗号分隔，HTTPS + 同源 Origin）白名单放行：

```bash
CONSOLE_ALLOWED_HOSTS=console.example.com,console.example.com:8443
```

OpenAI 兼容接口与 Anthropic 配置示例：

```bash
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

模型目录里可选 GPT-4.1、Claude Sonnet、DeepSeek Flash、DeepSeek V4 Pro、Gemini Flash，以及 xAI 的 Grok 4.7（`grok-4.7`）和 Grok 4.3（`grok-4.3`）。这两个 Grok id 来自 xAI 当前模型文档。其他 Grok 对话模型可在通联页「手填 modelId」里填写。

桌面版在「通联」页粘贴 xAI API Key 即可。这把密钥走和其他服务商相同的本机加密存储，请求只发往 `https://api.x.ai/v1`。上面的 `CONSOLE_KEY_XAI` 只给部署方的共享密钥用，而且要同时写上 baseURL 和 kind，并设置 `CONSOLE_ALLOW_SHARED_KEYS=1`。用户自己填的密钥不会改用环境变量里的地址。

## 目录结构

- `src/harness/`：本机 Harness 服务、工具实现、权限矩阵、工具循环、本地存储、入站筛选、工作区隔离与外部看门狗
- `src/lib/harness/`：前后端共享协议、客户端传输与 UI 单测
- `electron/` & `scripts/`：Electron 主进程、Preload 桥接、esbuild 与 `afterPack` 打包脚本
- `bin/yishitang.mjs`：`npx yishitang serve|supervise` 独立入口
- `src/app/` & `src/components/`：宗门、差事、议事、批阅、通联页面与组件
- `src/lib/ui-terms.ts`：统一古风中文文案词典
