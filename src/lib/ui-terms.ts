/**
 * Display copy only. Data fields, storage keys, and MessageBase.role stay as stored.
 * Safe on the server and the client: no window, clock, or locale.
 */

export const BRAND = "议事堂";
export const BRAND_MODERN = "指挥台";
export const SEAL = "宗";

export const LEAD = "宗主";
export const WORKER = "子弟";
export const WATCHDOG = "护法";
export const AGENT = "门人";
export const YOU = "你";
export const SYSTEM = "系统";
export const PATROL = "巡查";
export const PATROL_MODERN = "监测组";
export const SUPERVISOR = "督办";

export const LEGACY_LEAD_NAME = "负责人";
export const LEGACY_WATCHDOG_NAME = "Watchdog";

export const PROJECT = "宗门";
export const PROJECT_MODERN = "项目";
export const NEW_PROJECT = "新立宗门";
export const NEW_PROJECT_SHORT = "立宗";
export const FOUND_PROJECT = "立宗";
export const DELETE_PROJECT = "删除宗门";
export const CONFIRM_DELETE_PROJECT = "确认删除";
export const DELETE_PROJECT_HINT = "将一并移除该宗门下的门人、差事与议事记录。";

export const TASK = "差事";
export const TASK_MODERN = "任务";
export const DISPATCH = "派差事";
export const DISPATCH_SHORT = "派差";

export const SESSION = "议事";
export const SESSION_MODERN = "会话";
export const THREAD = "议题";
export const TIMELINE = "始末";
export const CONTEXT = "案头";

export const APPROVAL = "批阅";
export const APPROVAL_MODERN = "授权";
export const APPROVE = "准";
export const REJECT = "驳回";
export const CHANGE_SCOPE = "改范围";

export const CONNECTIONS = "通联";
export const CONNECTIONS_MODERN = "连接";

export const TRACE = "行迹";
export const TRACE_MODERN = "Trace";
export const ARCHIVE = "宗卷";
export const ALERT = "警讯";
export const TEAM = "门人";
export const DRILL = "演练";
export const LOADING = "展卷中…";
export const CHECK = "查验";
export const CHECKING = "查验中";
export const RECHECK = "重新查验";
export const CHECK_FAILED = "查验未过";
export const SWITCH_MODEL = "换模型";
export const MORE = "更多设置";
export const GUARD_STEP = "护法与巡查";
export const CONFIRM_STEP = "确认立宗";
export const SCAN_ONCE = "巡查一遍";
export const THINK_AGAIN = "再想想";
export const TASK_SHEET = "差事详情";
export const NEW_TASK_SHEET = "派差事";
export const SEARCH_TASKS = "搜索所求、督办";
export const NOTIFY_BOTH = "你和宗主";
export const NOTIFY_USER_ONLY = "只通知你";
export const NOTIFY_LEAD_ONLY = "只通知宗主";
export const RISK = { high: "高危", medium: "中危", low: "低危" } as const;
export const LEAD_DUTY = "统领本宗，对接你，分派并复核。";
export const WATCHDOG_DUTY = "只看进度、异常和偏离";
export const DRILL_CI = "演练：CI 失败";
export const DRILL_USAGE = "演练：记一笔超量用量";
export const DRILL_RECHECK = "演练：修复并重新查验";
export const SCAN_WHILE_CLOSED = "护法已关闭，巡查全部停用，这次巡查不产生巡查事件。";
export const PATROL_EVENT = "巡查事件";
export const PROJECT_NAME = "宗门名";
export const PROJECT_BRIEF = "宗门简要";
export const MARK_DRIFT = "标为偏离所求";
export const MARKED_DRIFT = "已标为偏离所求";

export const STATUS = {
  draft: "草拟",
  active: "办理中",
  pending_auth: "待批阅",
  blocked: "受阻",
  pending_review: "待复核",
  done: "办结",
} as const;

export const STATUS_MODERN = {
  draft: "草稿",
  active: "进行中",
  pending_auth: "待授权",
  blocked: "阻塞",
  pending_review: "待质检",
  done: "完成",
} as const;

export const AVAILABILITY = {
  ok: "可用",
  missing_cli: "缺 CLI",
  missing_key: "缺密钥",
  unverified: "未查验",
} as const;

/** Swappable BYOK copy. U10–U13 can replace these strings without moving call sites. */
export const NO_KEY_HINT = "在通联里填自己的密钥。";
export const KEY_FORMAT = "密钥格式不对";
export const KEY_STORED = "已存";
export const KEY_SAVE = "存入";
export const KEY_REPLACE = "替换";
export const KEY_CLEAR = "清除";
export const KEY_CANCEL = "作罢";
export const KEY_BROWSER_NOTE = "密钥只存在本浏览器，不上传保存。换浏览器或清除浏览器数据后需要重填。";
export const KEY_LOCAL_NOTE =
  "密钥本体以 AES-256-GCM 加密保存于本机 ~/.yishitang/keys.json，主密钥由 Windows DPAPI / macOS 钥匙串 / Linux libsecret 封装保护（不写浏览器缓存、不写日志）；若系统密钥加密不可用将直接拒绝保存，绝不退回明文。";
export const KEY_PLACEHOLDER = "粘贴密钥";
export const KEY_CLEAR_ALL = "全部清除";
export const KEY_CLEARED = "已清除。";

export const MONITOR_LABEL = {
  progress: "逾期未报",
  drift: "偏离所求",
  auth_pending: "批阅逾时",
  outbound: "外发文书",
  error: "运行出错",
  ci: "CI 失败",
  cost: "耗用",
} as const;

export const RESULT = {
  approved: "已准",
  rejected: "已驳",
  scope_changed: "已改范围",
} as const;

export const RESULT_MODERN = {
  approved: "已批准",
  rejected: "已拒绝",
  scope_changed: "已改范围",
} as const;

export const TASK_LABEL = {
  goal: "所求",
  role: "职司",
  ownerId: "督办",
  artifact: "呈交",
  agentId: "承办",
} as const;

export const TASK_LABEL_MODERN = {
  goal: "目标",
  role: "角色",
  ownerId: "负责人（人）",
  artifact: "输出物",
  agentId: "执行 Agent",
} as const;

export const BLOCKED_PREFIX = "受阻：";
export const BANNER_MARK = "讯：";
export const BANNER_UNREACHABLE = "讯：暂时无法确认通联状态。";
export const STORED_UNREACHABLE = "服务端不可达";

export const TRACE_WATCHDOG_DOWN = "巡查记录：护法已掉线。";
export const TRACE_WATCHDOG_BACK = "巡查记录：护法已恢复。";
export const TRACE_NOTIFY = "护法通知了";
export const NOTIFY_USER = "你";
export const NOTIFY_LEAD = "宗主";

export const OPEN_MENU = "打开菜单";
export const MENU_PROJECTS = "打开宗门";
export const MENU_TASKS = "打开差事";
export const MENU_APPROVALS = "打开批阅";
export const SCROLL_CUE = "向下";
export const HERO_IMAGE_LABEL = "梵高星夜风格的深蓝漩涡星空，金色星芒与弯月照耀着静谧山丘与村落";
export const EMPTY_PROJECTS = "还没有宗门";
export const EMPTY_TASKS = "没有差事";
export const EMPTY_APPROVALS = "没有待批阅";

export const ADD_CUSTOM_WORKER = "加自定义子弟";
export const WORKER_DUTY_HINT = "例如：翻译、数据分析、客服";
export const WORKER_NAME_REQUIRED = "填写名称。";

export const DESKTOP_REQUIRED = "需桌面版";
export const HARNESS_LABEL = "本机引擎";
export const HARNESS_MODERN = "Harness";
export const HARNESS_STATUS_LABEL = {
  checking: "探查中…",
  connected: "已接通",
  offline: "未启动",
  web_only: "需桌面版",
} as const;
export const PERMISSION_MODE_TITLE = "授权分级";
export const PERMISSION_MODE_LABEL = {
  ask: "询问",
  auto_edit: "自动接受编辑",
  delegate: "代我批准",
  full_access: "完全访问",
} as const;
export const PERMISSION_MODE_HINT = {
  ask: "写文件、执行命令、抓取网页与外部调用前都要经过批阅。",
  auto_edit: "工作区内读写与编辑自动放行；命令与外部访问仍需批阅。",
  delegate: "读写、网页抓取与 GitHub 只读自动放行；本机命令与 GitHub 写操作仍需批阅。",
  full_access: "文件写入、网页抓取与外部接口自动放行；本机命令、预算熔断、拍板提问与分支合并仍强制批阅。",
} as const;
export const FULL_ACCESS_CONFIRM_TITLE = "高危确认：开启「完全访问」模式";
export const FULL_ACCESS_CONFIRM_DESC =
  "切至「完全访问」后，文件写入、网页抓取与 GitHub 写入将跳过批阅自动放行（本机命令执行、预算熔断、拍板提问与 DAG 分支合并仍强制批阅）。确认开启？";
export const FULL_ACCESS_CONFIRM_BTN = "确认开启完全访问";
export const FULL_ACCESS_BANNER_TEXT =
  "当前处于「完全访问」高危模式：文件写入与外部写入将跳过批阅自动放行（本机命令与分支合并仍需批阅）。";
export const FULL_ACCESS_EXIT_BTN = "切回询问模式";
export const PAUSE_TURN = "暂停";
export const RESUME_TURN = "继续";
export const CANCEL_TURN = "中止";
export const SEND_MESSAGE = "发送";
export const LEAD_INPUT_PLACEHOLDER = "对宗主交代差事或发话…";
export const HARNESS_DESKTOP_HINT = "当前为网页版或未连接本机引擎（127.0.0.1），实机工具调用与工作区执行需桌面版。";

export const LOCAL_STORAGE_TITLE = "本地存储";
export const LOCAL_STORAGE_MODERN = "Storage";
export const IMPORT_LEGACY_BTN = "一键导入旧数据";
export const IMPORT_LEGACY_DONE = "旧数据已导入本机目录";
export const CLEAR_LEGACY_AFTER_IMPORT = "导入后清理浏览器旧缓存";
export const STORAGE_WEB_HINT = "当前为网页版，数据保存在本浏览器；迁至 ~/.yishitang 本地目录需桌面版。";

export const INTAKE_TITLE = "接单观察";
export const INTAKE_MODERN = "Intake";
export const INTAKE_MODE_LABEL = {
  observe: "观察模式（默认）",
  auto: "自动接单",
} as const;
export const INTAKE_DECISION_LABEL = {
  accept: "接单",
  ignore: "忽略",
  would_accept: "本来会接",
  followup_direct: "话题直通",
} as const;
export const INTAKE_SOURCE_LABEL = {
  user_paste: "用户粘贴",
  github_issue: "GitHub Issue",
  github_comment: "GitHub 评论",
  github_pr: "GitHub PR",
} as const;
export const AUTH_ENVELOPE_TITLE = "差事授权范围";
export const EXTERNAL_WATCHDOG_TITLE = "外部监护";
export const EXTERNAL_WATCHDOG_MODERN = "External Watchdog";
export const EXTERNAL_WATCHDOG_NOTE = "独立于宗门内「护法」规则巡查；负责监护引擎进程存活与卡死重启。";
export const STRUCTURED_QUESTION_HINT = "需要你拍板选择：";

export const GITHUB_POLLER_TITLE = "GitHub 自动轮询";
export const GITHUB_POLLER_MODERN = "GitHub Poller";
export const GITHUB_POLLER_NOTE = "定时拉取指定仓库的新 Issue / PR 与评论，直接送入上方接单观察或自动接单流程；Token 本体以 AES-256-GCM 加密（主密钥受系统保护）仅存本机 keys.json。";
export const WORKTREE_TITLE = "隔离工作区与分支";
export const WORKTREE_MODERN = "Git Worktree";
export const WORKTREE_NOTE = "主工作区为 Git 仓库时，每笔差事自动检出独立 git worktree 分支；非 Git 目录自动回退为独立隔离目录。";

export const APP_UPDATE_TITLE = "软件更新";
export const APP_UPDATE_MODERN = "Auto Update";
export const APP_UPDATE_NOTE = "桌面版启动时自动检查 GitHub Releases 新版本；升级时本机 ~/.yishitang 中的宗门、记录与密钥全部保留。";
export const APP_UPDATE_CHECK_BTN = "检查更新";
export const APP_UPDATE_NOW_BTN = "立即更新";
export const APP_UPDATE_RESTART_BTN = "立即重启更新";
export const APP_UPDATE_OPEN_PAGE_BTN = "前往下载新版";
export const APP_UPDATE_LATER_BTN = "稍后再说";

export const ROLES_SIDEBAR_TITLE = "职位";
export const ROLE_GROUP_CORE = "中枢";
export const ROLE_GROUP_WORKERS = "子弟";
export const BACK_LABEL = "返回";
export const BACK_TO_PROJECTS = "返回宗门列表";
export const PROGRESS_SIDEBAR_TITLE = "工作进度";
export const PROGRESS_MINDMAP_TITLE = "工作进度 · 思维导图";
export const PROGRESS_EXPAND_ALL = "全部展开";
export const PROGRESS_COLLAPSE_LEAVES = "收起子项";
export const WORKSPACE_DRAWER_LABEL = "工作区与行迹";
export const WORKER_DIRECT_HINT = "子弟不直接越级接单，由宗主统筹分派并复核。";
export const DELEGATE_VIA_LEAD = "转由宗主派差";
export const INLINE_APPROVALS_TITLE = "当前待批阅";

export const BUDGET_GUARD_TITLE = "运行时成本熔断与上下文压缩";
export const BUDGET_GUARD_MODERN = "Budget & Compaction";
export const BUDGET_GUARD_NOTE =
  "每次调用大模型前自动校验单轮/单差事/单日 Token 限额，触线立即暂停待批；超长工具输出自动落盘归档，历史过长自动滚动摘要压缩。";
export const MEMORY_STORE_TITLE = "宗门长期记忆与经验沉淀";
export const MEMORY_STORE_MODERN = "Long-Term Memory";
export const MEMORY_STORE_NOTE =
  "纯本地保存在 ~/.yishitang/memory/；批阅驳回或改范围会自动提炼规矩与避坑，下次对话自动按相关性注入，并可随时增删改。";
export const MEMORY_KIND_LABEL = {
  rule: "规矩",
  preference: "偏好",
  pitfall: "避坑",
  architecture: "架构",
} as const;
export const CI_HEALER_TITLE = "CI 失败自动诊断与自愈";
export const CI_HEALER_MODERN = "CI Self-Healing";
export const CI_HEALER_NOTE =
  "自动拉取失败的 GitHub Actions 日志并在隔离工作区触发限次修复；达到上限立即停止重试并升级人工拍板。";
export const SANDBOX_TITLE = "分层执行沙箱";
export const SANDBOX_MODERN = "Execution Sandbox";
export const SANDBOX_NOTE =
  "默认开启「进程硬隔离」（清洗密钥环境变量 + 进程树超时强杀）；本机检测到 Docker 时可一键切为容器隔离（默认 --network=none）。";
export const SANDBOX_MODE_LABEL = {
  process_hardened: "进程硬隔离（默认，免依赖）",
  docker_container: "Docker 容器沙箱（强隔离）",
} as const;

export function displayProjectRole(role: string | null | undefined): string {
  if (role === "lead") return LEAD;
  if (role === "watchdog") return WATCHDOG;
  return WORKER;
}

export function displayAgentName(name: string | null | undefined): string {
  if (name === LEGACY_LEAD_NAME) return LEAD;
  if (name === LEGACY_WATCHDOG_NAME) return WATCHDOG;
  return name ?? "";
}

export function displayRole(role: string | null | undefined): string {
  if (role === LEGACY_LEAD_NAME || role === "lead") return LEAD;
  if (role === LEGACY_WATCHDOG_NAME || role === "watchdog") return WATCHDOG;
  return role ?? "";
}

export function displayBanner(text: string): string {
  if (text === STORED_UNREACHABLE) return BANNER_UNREACHABLE;
  if (text.startsWith(BANNER_MARK)) return text;
  return `${BANNER_MARK}${text}`;
}
