# 指挥台

多 Agent 指挥台（multi-agent-console）的 v0 界面。三页：任务、会话、授权。示例数据在浏览器内存里，刷新后回到初始状态。

## 在线演示

https://multi-agent-console.vercel.app

本项目是 BYOK：每位使用者在设置里填写自己的模型 API Key，密钥只留在自己的浏览器里。

## 运行

开发服务只绑定本机，不监听局域网：

```bash
npm install
npm run dev
```

浏览器打开 `http://127.0.0.1:3000`。`npm start` 同样带 `-H 127.0.0.1`。

## API Key

每个人在通联页填写自己的密钥。密钥只留在本浏览器的 `localStorage`（`console.userKeys.v1`），请求时放在 `X-Console-Key` 头里，服务端用完即弃，不写入磁盘、日志或响应。不要加 `NEXT_PUBLIC_` 前缀，也不要写进 `next.config` 的 `env`。

部署方的共享密钥默认关闭。本地开发若要让没填密钥的人使用 `.env.local` 里的密钥，必须写成下面这一行并重启开发服务（改这个开关也要重启）：

```bash
CONSOLE_ALLOW_SHARED_KEYS=1
```

打开共享后，任何能打开这个网址的人都在花部署方的额度。正式部署请只在明确接受这一点时设置。

非本机访问还要白名单主机。`localhost` 和 `127.0.0.1` 始终允许。其他主机写在 `CONSOLE_ALLOWED_HOSTS`（逗号分隔，精确匹配）。写成 `host:port` 时按完整主机加端口匹配；不带端口时只匹配该主机的 443 端口。未设置时只允许本机。非本机必须是 HTTPS，Origin 必须是 `https://` 加该主机。

```bash
CONSOLE_ALLOWED_HOSTS=console.example.com,console.example.com:8443
```

用户密钥只会发往代码里写死的 OpenAI、Anthropic、DeepSeek、Google 官方地址。`CONSOLE_BASEURL_` 和 `CONSOLE_KIND_` 只影响共享密钥和自定义服务商，改不了用户密钥的目标。自定义服务商不接受浏览器里的密钥。

OpenAI 兼容接口（含自定义 baseURL）：

```bash
CONSOLE_KEY_OPENAI=sk-your-openai-key
# 可省略，默认 https://api.openai.com/v1 与 openai_compatible
CONSOLE_BASEURL_OPENAI=https://api.openai.com/v1
CONSOLE_KIND_OPENAI=openai_compatible

# 其他兼容服务必须三项都写。名字里的非字母数字会变成下划线。
CONSOLE_KEY_DEEPSEEK=sk-your-deepseek-key
CONSOLE_BASEURL_DEEPSEEK=https://api.deepseek.com/v1
CONSOLE_KIND_DEEPSEEK=openai_compatible
# 只有不支持 /models 时才显式改为 min_call
# CONSOLE_CHECK_DEEPSEEK=min_call
```

DeepSeek 的目录默认模型是 `deepseek-flash`，也可以选 `deepseek-v4-pro`。检查按 `GET /models` 的 id 精确匹配。`deepseek-chat` 仍可作为对话接口的旧别名，但当前模型列表里没有它，重新检查会显示「该 key 下没有这个模型」。

Anthropic：

```bash
CONSOLE_KEY_ANTHROPIC=sk-ant-your-anthropic-key
# 可省略，默认 https://api.anthropic.com 与 anthropic
CONSOLE_BASEURL_ANTHROPIC=https://api.anthropic.com
CONSOLE_KIND_ANTHROPIC=anthropic
```

改完 `.env.local` 后重启 `npm run dev`。打开连接页，应看到「已配置 / 未配置」。到项目里给 bot 选择该 key 下列出的 modelId（DeepSeek 用 `deepseek-flash` 或 `deepseek-v4-pro`），点重新检查。

人工冒烟（自动化测试不使用真实 key）：

1. 配好上面的变量并重启。
2. 新建项目或打开已有项目，给 Watchdog 选一个该 key 下真实存在的 modelId，点重新检查，几秒内应显示可用。Trace 里有 `check`，只有 credentialRef，没有 key。
3. 对 Watchdog 说一句进度问题。先在 Trace 看到转给负责人，再看到模型回复和 `model_call`。
4. 给一个 api_key 子 bot 派一张任务单。回复应写成任务汇报，任务进入待质检，用户对话里没有该子 bot 的发言。
5. 把 key 改错或删掉后重启，再刷新：对应 bot 不能派单，页面不出现 key 的任何片段。

## 目录

- `src/app/tasks` 任务：筛选、任务行、右侧派单抽屉
- `src/app/sessions` 会话：线程、时间线、上下文
- `src/app/approvals` 授权：待批 / 已处理
- `src/lib/domain` v0 类型。后续 User、Agent、Task、Session 的领域模型放这里
- `src/styles/tokens.css` 地面、发丝、状态色、唯一圆角

派单五项（草稿提交进行前必须齐）：目标、角色、负责人、输出物、执行 Agent。

## 非目标

主题切换、Trace 独立页、在会话里直接批准高风险、自定义状态色。
