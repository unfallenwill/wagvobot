/**
 * The bilingual text of the interface (FR-U-14, D-19).
 *
 * Every label, status, banner and hint the interface shows comes from one of
 * the two dictionaries below. The locale is chosen from what the host reports
 * (its BCP 47 `locale`): a Chinese tag selects `zh`, anything else selects
 * `en`. When the host reports nothing, the configuration value `ui.locale`
 * would be the fallback; no snapshot or status exposes it yet, so `en` is the
 * fallback in practice.
 *
 * Agent output is never put through a dictionary: it is shown verbatim.
 *
 * @file The message dictionaries and the locale provider.
 */
import { createContext, useContext, type ReactNode } from "react";
import type { ActivityFilter, AgentStatus, SessionState } from "./model.js";

/** The two languages the interface speaks (D-19). */
export type Locale = "en" | "zh";

/** The text the session list and the new-session form show. */
export interface SessionListMessages {
  /** The heading of the session column. */
  readonly title: string;
  /** The button that opens the form. */
  readonly newSession: string;
  /** What an empty list says. */
  readonly empty: string;
  /** The badge of the pending items. */
  readonly pending: string;
  /** What the chat column says when no session is open. */
  readonly selectHint: string;
}

/** The text of the new-session form. */
export interface NewSessionMessages {
  /** The heading of the form. */
  readonly title: string;
  /** The label of the agent kind select. */
  readonly agentKind: string;
  /** The label of the working directory input. */
  readonly workspace: string;
  /** The placeholder of the working directory input. */
  readonly workspacePlaceholder: string;
  /** The label of the title input. */
  readonly titleOptional: string;
  /** The legend of the limits fieldset. */
  readonly limitsOptional: string;
  /** The concurrency label. */
  readonly concurrency: string;
  /** The living-agents label. */
  readonly livingAgents: string;
  /** The depth label. */
  readonly depth: string;
  /** The turn-timeout label. */
  readonly turnTimeoutMinutes: string;
  /** The active-time label. */
  readonly activeTimeMinutes: string;
  /** The token-budget label. */
  readonly tokenBudget: string;
  /** The cost-budget label. */
  readonly costBudget: string;
  /** The privacy notice (NFR-3). */
  readonly privacy: string;
  /** The confirmation an unmanaged root needs (A-10). */
  readonly unmanagedConfirm: string;
  /** The submit button. */
  readonly create: string;
  /** The submit button while the create is running. */
  readonly creating: string;
  /** The retry button after a sign-in failure. */
  readonly retry: string;
  /** The cancel button. */
  readonly cancel: string;
  /** The error of a missing working directory. */
  readonly workspaceRequired: string;
  /** The prefix of the invalid-limits error. */
  readonly invalidLimits: string;
  /** The error of a missing confirmation. */
  readonly unmanagedRequired: string;
  /** The title of the sign-in alert. */
  readonly needsAuthTitle: string;
  /** The hint of the sign-in alert. */
  readonly needsAuthHint: string;
}

/** The text of the pending-items panel. */
export interface PendingMessages {
  /** The heading of the panel. */
  readonly title: string;
  /** The prefix of the agent line. */
  readonly from: string;
  /** The explanation of why an item was not auto-approved. */
  readonly whyNotAutoApproved: string;
  /** The button that allows an action once. */
  readonly allowOnce: string;
  /** The button that denies an action. */
  readonly deny: string;
  /** The label of a free answer field. */
  readonly answer: string;
  /** The button that submits an answer. */
  readonly submitAnswer: string;
  /** The first option of an enum field. */
  readonly choose: string;
}

/** The text of the conversation panel. */
export interface ConversationMessages {
  /** The accessible name of the panel. */
  readonly label: string;
  /** What an empty conversation says. */
  readonly empty: string;
  /** The speaker label of the user. */
  readonly you: string;
  /** The speaker label of a system note. */
  readonly system: string;
  /** The speaker label when an agent path is missing. */
  readonly agentFallback: string;
  /** The suffix of a message that is still streaming. */
  readonly streaming: string;
}

/** The text of the agent tree. */
export interface TreeMessages {
  /** The accessible name of the tree. */
  readonly label: string;
  /** The heading of the tree. */
  readonly title: string;
  /** The badge of an agent in a worktree. */
  readonly worktree: string;
}

/** The text of the activity stream. */
export interface ActivityMessages {
  /** The label of the filter select. */
  readonly filter: string;
  /** The accessible name of the filter select. */
  readonly filterLabel: string;
  /** What an empty stream says. */
  readonly empty: string;
  /** The label of command output. */
  readonly commandOutput: string;
  /** The label of a thought. */
  readonly thought: string;
  /** The label of a plan. */
  readonly plan: string;
  /** The label of a usage update. */
  readonly usage: string;
  /** The button that expands cut text. */
  readonly showMore: string;
  /** The button that collapses expanded text. */
  readonly showLess: string;
  /** The label of each filter. */
  readonly filters: Record<ActivityFilter, string>;
}

/** The text of the command bar. */
export interface CommandMessages {
  /** The label of the message box. */
  readonly messageTo: string;
  /** The send button. */
  readonly send: string;
  /** The follow-up button. */
  readonly followUp: string;
  /** The interrupt button. */
  readonly interrupt: string;
  /** The close button. */
  readonly close: string;
  /** The question a close asks first. */
  readonly confirmClose: string;
}

/** The text of the board tab. */
export interface BoardMessages {
  /** The heading of the tab. */
  readonly title: string;
  /** What a board with no channel says. */
  readonly noChannel: string;
  /** The accessible name of the channel list. */
  readonly channels: string;
  /** The label of a new-thread box. */
  readonly newThread: string;
  /** The placeholder of a new-thread box. */
  readonly newThreadPlaceholder: string;
  /** The button that creates a thread. */
  readonly createThread: string;
  /** What a channel with no thread says. */
  readonly noThreads: string;
  /** The label of a thread's reply count. */
  readonly replies: string;
  /** The button that opens a thread. */
  readonly openThread: string;
  /** The button that loads the next page. */
  readonly loadMore: string;
  /** The button that shows the full body of a post. */
  readonly showFull: string;
  /** The button that hides the full body of a post. */
  readonly hideFull: string;
  /** The label of a reply box. */
  readonly reply: string;
  /** The placeholder of a reply box. */
  readonly replyPlaceholder: string;
  /** The button that sends a reply. */
  readonly sendReply: string;
  /** The label of the search box. */
  readonly search: string;
  /** The placeholder of the search box. */
  readonly searchPlaceholder: string;
  /** The button that runs a search. */
  readonly runSearch: string;
  /** What a search with no match says. */
  readonly noResults: string;
  /** The button that leaves a thread or a search. */
  readonly back: string;
  /** What the tab says when no tool can be called. */
  readonly unavailable: string;
  /** The label of the author of a post. */
  readonly by: string;
  /** The label of the post count. */
  readonly posts: string;
  /** The accessible name of one thread. */
  readonly threadLabel: string;
}

/** The text of the budget tab. */
export interface BudgetMessages {
  /** The heading of the tab. */
  readonly title: string;
  /** The line that names the tokens of the session. */
  readonly tokensOf: string;
  /** The line that names the cost of the session. */
  readonly costOf: string;
  /** What a missing value says. */
  readonly notReported: string;
  /** The heading of the per-agent rows. */
  readonly perAgent: string;
  /** The column heading of the context size. */
  readonly context: string;
  /** The line that names the active time. */
  readonly activeTimeOf: string;
  /** The heading of the limits. */
  readonly limitsTitle: string;
  /** The concurrency limit. */
  readonly concurrency: string;
  /** The living-agents limit. */
  readonly livingAgents: string;
  /** The depth limit. */
  readonly depth: string;
  /** The turn-timeout limit. */
  readonly turnTimeout: string;
  /** The active-time limit. */
  readonly activeTime: string;
  /** The token budget. */
  readonly maxTokens: string;
  /** The cost budget. */
  readonly maxCost: string;
  /** The shortest wait. */
  readonly waitMin: string;
  /** The longest wait. */
  readonly waitMax: string;
  /** The default wait. */
  readonly waitDefault: string;
  /** The idle unload. */
  readonly idleUnload: string;
  /** The word for a limit that is not set. */
  readonly unlimited: string;
  /** The title of the paused banner. */
  readonly pausedTitle: string;
  /** The button that raises the exhausted limits. */
  readonly raise: string;
  /** The button that ends the session. */
  readonly end: string;
  /** The question an end asks first. */
  readonly confirmEnd: string;
}

/** The text of the settings tab. */
export interface SettingsMessages {
  /** The heading of the tab. */
  readonly title: string;
  /** The line that names the session id. */
  readonly idOf: string;
  /** The line that names the agent kind. */
  readonly agentKindOf: string;
  /** The line that names the working directory. */
  readonly workspaceOf: string;
  /** The line that names the state. */
  readonly stateOf: string;
  /** The unmanaged warning. */
  readonly unmanaged: string;
  /** The line that says a session is managed. */
  readonly managed: string;
  /** The heading of the limits form. */
  readonly limitsTitle: string;
  /** The save button. */
  readonly saveLimits: string;
  /** The notice after limits were saved. */
  readonly limitsSaved: string;
  /** The notice when no input changed. */
  readonly noLimitChange: string;
  /** The prefix of the invalid-limits error. */
  readonly invalidLimits: string;
  /** The end-session button. */
  readonly endSession: string;
  /** The question an end asks first. */
  readonly confirmEnd: string;
  /** What the tab says when no tool can be called. */
  readonly unavailable: string;
}

/** The text of the export panel. */
export interface ExportMessages {
  /** The export button. */
  readonly button: string;
  /** The button while the export is built. */
  readonly exporting: string;
  /** The notice after a host download. */
  readonly downloaded: string;
  /** The heading of the copy fallback. */
  readonly fallbackTitle: string;
  /** The accessible name of the fallback panel. */
  readonly panel: string;
  /** The hint of the copy fallback. */
  readonly fallbackHint: string;
  /** The copy button. */
  readonly copy: string;
  /** The notice after a copy. */
  readonly copied: string;
  /** The notice after a failed copy. */
  readonly copyFailed: string;
  /** The label of the Markdown box. */
  readonly markdownLabel: string;
}

/** The text of the banners. */
export interface BannerMessages {
  /** The title of the unmanaged banner. */
  readonly unmanagedTitle: string;
  /** What the unmanaged banner says when no reason is given. */
  readonly unmanagedFallback: string;
  /** The title of the interrupted banner. */
  readonly interruptedTitle: string;
  /** What the interrupted banner says. */
  readonly interruptedBody: string;
  /** The button that continues an interrupted session. */
  readonly resume: string;
  /** The title of the paused banner. */
  readonly pausedTitle: string;
}

/** The text of the fullscreen control. */
export interface FullscreenMessages {
  /** The label that enters fullscreen. */
  readonly enter: string;
  /** The label that leaves fullscreen. */
  readonly exit: string;
}

/** Every string the interface shows. */
export interface Messages {
  /** The title and the status line of the page. */
  readonly app: {
    readonly title: string;
    readonly subtitle: string;
    readonly connected: string;
    readonly connecting: string;
  };
  /** The names of the panes on a narrow screen. */
  readonly panes: {
    readonly sessions: string;
    readonly chat: string;
    readonly agents: string;
  };
  /** The shared controls. */
  readonly common: {
    readonly dismiss: string;
    readonly cancel: string;
    readonly retry: string;
    readonly send: string;
    readonly close: string;
    readonly submit: string;
    readonly notReported: string;
  };
  /** The accessible names of the regions. */
  readonly labels: {
    readonly pending: string;
    readonly question: string;
    readonly activity: string;
    readonly inspector: string;
    readonly panes: string;
    readonly sessionList: string;
    readonly newSessionForm: string;
  };
  /** The error banner. */
  readonly errors: { readonly title: string };
  /** The session column. */
  readonly sessionList: SessionListMessages;
  /** The new-session form. */
  readonly newSession: NewSessionMessages;
  /** The pending-items panel. */
  readonly pending: PendingMessages;
  /** The conversation panel. */
  readonly conversation: ConversationMessages;
  /** The agent tree. */
  readonly tree: TreeMessages;
  /** The four inspector tabs. */
  readonly tabs: {
    readonly label: string;
    readonly activity: string;
    readonly board: string;
    readonly budget: string;
    readonly settings: string;
  };
  /** The activity stream. */
  readonly activity: ActivityMessages;
  /** The state of a session or an agent. */
  readonly status: Record<SessionState | AgentStatus, string>;
  /** The command bar. */
  readonly commands: CommandMessages;
  /** The banners at the top of the conversation. */
  readonly banner: BannerMessages;
  /** The board tab. */
  readonly board: BoardMessages;
  /** The budget tab. */
  readonly budget: BudgetMessages;
  /** The settings tab. */
  readonly settings: SettingsMessages;
  /** The export panel. */
  readonly export: ExportMessages;
  /** The fullscreen control. */
  readonly fullscreen: FullscreenMessages;
}

/** The English dictionary. */
export const en: Messages = {
  app: {
    title: "WagvobBot",
    subtitle:
      "A local agent team. The runtime keeps working when this page closes.",
    connected: "connected",
    connecting: "connecting…",
  },
  panes: { sessions: "Sessions", chat: "Chat", agents: "Agents" },
  common: {
    dismiss: "Dismiss",
    cancel: "Cancel",
    retry: "Retry",
    send: "Send",
    close: "Close",
    submit: "Submit answer",
    notReported: "not reported",
  },
  labels: {
    pending: "Pending items",
    question: "Question",
    activity: "Activity",
    inspector: "Inspector",
    panes: "Panes",
    sessionList: "Sessions",
    newSessionForm: "New session",
  },
  errors: { title: "Something went wrong" },
  sessionList: {
    title: "Sessions",
    newSession: "New session",
    empty: "No session yet.",
    pending: "pending",
    selectHint: "Select a session, or create one.",
  },
  newSession: {
    title: "New session",
    agentKind: "Agent kind",
    workspace: "Working directory",
    workspacePlaceholder: "/absolute/path",
    titleOptional: "Title (optional)",
    limitsOptional: "Limits (optional)",
    concurrency: "Concurrency",
    livingAgents: "Living agents",
    depth: "Depth",
    turnTimeoutMinutes: "Turn timeout (minutes)",
    activeTimeMinutes: "Active time (minutes)",
    tokenBudget: "Token budget",
    costBudget: "Cost budget",
    privacy:
      "Privacy: every agent sends the conversation and the contents of the working directory to its provider. The session record stays on this machine.",
    unmanagedConfirm:
      "This agent cannot be governed by the permission rules. I still want to use it.",
    create: "Create session",
    creating: "Creating…",
    retry: "Retry",
    cancel: "Cancel",
    workspaceRequired: "A working directory is required.",
    invalidLimits: "These limits are not valid",
    unmanagedRequired: "Confirm that the unmanaged root may be used.",
    needsAuthTitle: "The agent is not signed in",
    needsAuthHint: "Sign in with the agent's own command, then retry.",
  },
  pending: {
    title: "Waiting for you ({count})",
    from: "From",
    whyNotAutoApproved: "why it was not auto-approved",
    allowOnce: "Allow once",
    deny: "Deny",
    answer: "Answer",
    submitAnswer: "Submit answer",
    choose: "Choose…",
  },
  conversation: {
    label: "Conversation",
    empty: "No messages yet.",
    you: "You",
    system: "System",
    agentFallback: "Agent",
    streaming: "streaming…",
  },
  tree: { label: "Agent tree", title: "Agents", worktree: "worktree" },
  tabs: {
    label: "Inspector tabs",
    activity: "activity",
    board: "board",
    budget: "budget",
    settings: "settings",
  },
  activity: {
    filter: "Filter",
    filterLabel: "Filter activity",
    empty: "No activity yet.",
    commandOutput: "Command output",
    thought: "Thought",
    plan: "Plan",
    usage: "Usage",
    showMore: "Show more",
    showLess: "Show less",
    filters: {
      all: "all",
      message: "message",
      tool_call: "tool_call",
      command_output: "command_output",
      plan: "plan",
      usage: "usage",
    },
  },
  status: {
    starting: "starting",
    idle: "idle",
    running: "running",
    paused: "paused",
    error: "error",
    ended: "ended",
    pending_init: "pending_init",
    completed: "completed",
    interrupted: "interrupted",
    errored: "errored",
    crashed: "crashed",
    shutdown: "shutdown",
  },
  commands: {
    messageTo: "Message to {agent}",
    send: "Send",
    followUp: "Follow up",
    interrupt: "Interrupt",
    close: "Close",
    confirmClose: "Close the agent {agent}?",
  },
  banner: {
    unmanagedTitle: "This session is unmanaged",
    unmanagedFallback: "The permission rules cannot govern this agent.",
    interruptedTitle: "The session was interrupted",
    interruptedBody:
      "The daemon stopped while the session was alive. Sending root a message continues it ({mode}).",
    resume: "Resume session",
    pausedTitle: "The session is paused",
  },
  board: {
    title: "Board",
    noChannel: "The board has no channel yet.",
    channels: "Channels",
    newThread: "New thread",
    newThreadPlaceholder: "Start a thread in {channel}",
    createThread: "Post thread",
    noThreads: "This channel has no thread yet.",
    replies: "{count} repl(ies)",
    openThread: "Open thread",
    loadMore: "Load more",
    showFull: "Show full text",
    hideFull: "Show less",
    reply: "Reply",
    replyPlaceholder: "Reply to this thread",
    sendReply: "Post reply",
    search: "Search",
    searchPlaceholder: "Search the board",
    runSearch: "Search",
    noResults: "No post matches.",
    back: "Back",
    unavailable: "The board cannot be reached from this page.",
    by: "by {author}",
    posts: "{count} post(s)",
    threadLabel: "thread {id}",
  },
  budget: {
    title: "Budget",
    tokensOf: "Tokens: {tokens}",
    costOf: "Cost: {cost}",
    notReported: "not reported",
    perAgent: "Per agent",
    context: "Context",
    activeTimeOf: "Active time: {active} of {limit}",
    limitsTitle: "Limits",
    concurrency: "Concurrency",
    livingAgents: "Living agents",
    depth: "Depth",
    turnTimeout: "Turn timeout",
    activeTime: "Active time",
    maxTokens: "Token budget",
    maxCost: "Cost budget",
    waitMin: "Shortest wait",
    waitMax: "Longest wait",
    waitDefault: "Default wait",
    idleUnload: "Idle unload",
    unlimited: "unlimited",
    pausedTitle: "The session is paused",
    raise: "Raise limits",
    end: "End session",
    confirmEnd: "End this session?",
  },
  settings: {
    title: "Settings",
    idOf: "Session id: {id}",
    agentKindOf: "Agent kind: {kind}",
    workspaceOf: "Workspace: {workspace}",
    stateOf: "State: {state}",
    unmanaged: "This session is unmanaged.",
    managed: "This session is managed by the permission rules.",
    limitsTitle: "Adjust the limits",
    saveLimits: "Save limits",
    limitsSaved: "The limits were saved.",
    noLimitChange: "No limit was changed.",
    invalidLimits: "These limits are not valid",
    endSession: "End session",
    confirmEnd: "End this session?",
    unavailable: "Settings cannot be changed from this page.",
  },
  export: {
    button: "Export",
    exporting: "Exporting…",
    downloaded: "The export was sent to the host.",
    fallbackTitle: "Markdown export",
    panel: "Export panel",
    fallbackHint:
      "This host has no download capability. Copy the Markdown below.",
    copy: "Copy Markdown",
    copied: "Copied.",
    copyFailed: "The clipboard is not available. Select the text instead.",
    markdownLabel: "Markdown export",
  },
  fullscreen: { enter: "Fullscreen", exit: "Exit fullscreen" },
};

/** The Chinese dictionary. */
export const zh: Messages = {
  app: {
    title: "WagvobBot",
    subtitle: "本地 agent 团队。关闭此页面后，运行时仍会继续工作。",
    connected: "已连接",
    connecting: "连接中…",
  },
  panes: { sessions: "会话", chat: "对话", agents: "Agent" },
  common: {
    dismiss: "关闭",
    cancel: "取消",
    retry: "重试",
    send: "发送",
    close: "关闭",
    submit: "提交回答",
    notReported: "未上报",
  },
  labels: {
    pending: "待处理事项",
    question: "提问",
    activity: "活动流",
    inspector: "检查器",
    panes: "面板",
    sessionList: "会话列表",
    newSessionForm: "新建会话",
  },
  errors: { title: "出错了" },
  sessionList: {
    title: "会话",
    newSession: "新建会话",
    empty: "还没有会话。",
    pending: "待办",
    selectHint: "选择一个会话，或新建一个。",
  },
  newSession: {
    title: "新建会话",
    agentKind: "Agent 种类",
    workspace: "工作目录",
    workspacePlaceholder: "/绝对/路径",
    titleOptional: "标题（可选）",
    limitsOptional: "限额（可选）",
    concurrency: "并发槽位",
    livingAgents: "存活 agent 数",
    depth: "树深",
    turnTimeoutMinutes: "单次 turn 超时（分钟）",
    activeTimeMinutes: "活跃时间（分钟）",
    tokenBudget: "token 预算",
    costBudget: "费用预算",
    privacy:
      "隐私：每个 agent 都会把对话内容和工作目录的内容发给各自的服务商。会话记录只留在本机。",
    unmanagedConfirm: "这个 agent 不受权限规则管控。我仍然要使用它。",
    create: "创建会话",
    creating: "创建中…",
    retry: "重试",
    cancel: "取消",
    workspaceRequired: "必须填写工作目录。",
    invalidLimits: "这些限额无效",
    unmanagedRequired: "请确认可以使用不受管控的 root。",
    needsAuthTitle: "agent 尚未登录",
    needsAuthHint: "请用该 agent 自己的命令登录，然后重试。",
  },
  pending: {
    title: "等你处理（{count}）",
    from: "来自",
    whyNotAutoApproved: "为什么没有自动批准",
    allowOnce: "允许一次",
    deny: "拒绝",
    answer: "回答",
    submitAnswer: "提交回答",
    choose: "请选择…",
  },
  conversation: {
    label: "对话",
    empty: "还没有消息。",
    you: "你",
    system: "系统",
    agentFallback: "Agent",
    streaming: "生成中…",
  },
  tree: { label: "Agent 树", title: "Agent", worktree: "worktree" },
  tabs: {
    label: "标签页",
    activity: "活动流",
    board: "消息板",
    budget: "预算",
    settings: "设置",
  },
  activity: {
    filter: "筛选",
    filterLabel: "筛选活动",
    empty: "还没有活动。",
    commandOutput: "命令输出",
    thought: "思考",
    plan: "计划",
    usage: "用量",
    showMore: "展开",
    showLess: "收起",
    filters: {
      all: "全部",
      message: "消息",
      tool_call: "工具调用",
      command_output: "命令输出",
      plan: "计划",
      usage: "用量",
    },
  },
  status: {
    starting: "创建中",
    idle: "空闲",
    running: "执行中",
    paused: "已暂停",
    error: "错误",
    ended: "已结束",
    pending_init: "等待启动",
    completed: "已完成",
    interrupted: "已中断",
    errored: "出错",
    crashed: "已崩溃",
    shutdown: "已关闭",
  },
  commands: {
    messageTo: "发给 {agent} 的消息",
    send: "发送",
    followUp: "追加任务",
    interrupt: "中断",
    close: "关闭",
    confirmClose: "关闭 agent {agent}？",
  },
  banner: {
    unmanagedTitle: "这个会话不受管控",
    unmanagedFallback: "权限规则无法管控这个 agent。",
    interruptedTitle: "会话已中断",
    interruptedBody:
      "守护进程在会话还活着时停止了。给 root 发一条消息即可继续（{mode}）。",
    resume: "继续会话",
    pausedTitle: "会话已暂停",
  },
  board: {
    title: "消息板",
    noChannel: "消息板还没有频道。",
    channels: "频道",
    newThread: "新线程",
    newThreadPlaceholder: "在 {channel} 里发起一个线程",
    createThread: "发布主贴",
    noThreads: "这个频道还没有线程。",
    replies: "{count} 条回复",
    openThread: "打开线程",
    loadMore: "加载更多",
    showFull: "查看全文",
    hideFull: "收起",
    reply: "回复",
    replyPlaceholder: "回复这个线程",
    sendReply: "发布回复",
    search: "搜索",
    searchPlaceholder: "搜索消息板",
    runSearch: "搜索",
    noResults: "没有匹配的帖子。",
    back: "返回",
    unavailable: "此页面无法访问消息板。",
    by: "作者 {author}",
    posts: "{count} 条帖子",
    threadLabel: "线程 {id}",
  },
  budget: {
    title: "预算",
    tokensOf: "token：{tokens}",
    costOf: "费用：{cost}",
    notReported: "未上报",
    perAgent: "每个 agent",
    context: "上下文",
    activeTimeOf: "活跃时间：{active}，上限 {limit}",
    limitsTitle: "限额",
    concurrency: "并发槽位",
    livingAgents: "存活 agent 数",
    depth: "树深",
    turnTimeout: "单次 turn 超时",
    activeTime: "活跃时间",
    maxTokens: "token 预算",
    maxCost: "费用预算",
    waitMin: "最短等待",
    waitMax: "最长等待",
    waitDefault: "默认等待",
    idleUnload: "空闲卸载",
    unlimited: "不限",
    pausedTitle: "会话已暂停",
    raise: "提高上限",
    end: "结束会话",
    confirmEnd: "结束这个会话？",
  },
  settings: {
    title: "设置",
    idOf: "会话编号：{id}",
    agentKindOf: "Agent 种类：{kind}",
    workspaceOf: "工作目录：{workspace}",
    stateOf: "状态：{state}",
    unmanaged: "这个会话不受管控。",
    managed: "这个会话受权限规则管控。",
    limitsTitle: "调整限额",
    saveLimits: "保存限额",
    limitsSaved: "限额已保存。",
    noLimitChange: "没有限额被改动。",
    invalidLimits: "这些限额无效",
    endSession: "结束会话",
    confirmEnd: "结束这个会话？",
    unavailable: "此页面无法修改设置。",
  },
  export: {
    button: "导出",
    exporting: "导出中…",
    downloaded: "导出已交给宿主下载。",
    fallbackTitle: "Markdown 导出",
    panel: "导出面板",
    fallbackHint: "此宿主不支持下载。请复制下面的 Markdown。",
    copy: "复制 Markdown",
    copied: "已复制。",
    copyFailed: "剪贴板不可用。请手动选择文本。",
    markdownLabel: "Markdown 导出",
  },
  fullscreen: { enter: "全屏", exit: "退出全屏" },
};

/** The dictionaries, by locale. */
export const MESSAGES: Readonly<Record<Locale, Messages>> = { en, zh };

/**
 * Chooses the locale from what the host and the configuration report.
 *
 * The host value wins. A tag that starts with `zh` selects Chinese, anything
 * else English. A missing value falls through to the configuration value and
 * then to English (D-19).
 *
 * @param hostLocale - The BCP 47 locale the host reported.
 * @param configLocale - The `ui.locale` fallback, when it is available.
 * @returns The locale to use.
 */
export function resolveLocale(
  hostLocale?: string | null,
  configLocale?: string | null,
): Locale {
  const source = (hostLocale?.trim() ?? "") || (configLocale?.trim() ?? "");
  return source.toLowerCase().startsWith("zh") ? "zh" : "en";
}

/**
 * Replaces `{name}` placeholders in a message.
 *
 * @param template - The message, with placeholders.
 * @param values - The values, by placeholder name.
 * @returns The message with the values filled in.
 */
export function formatText(
  template: string,
  values: Readonly<Record<string, string | number>>,
): string {
  return template.replace(/\{(\w+)\}/gu, (match, name: string) =>
    name in values ? String(values[name]) : match,
  );
}

/** The context that carries the active dictionary. */
const MessagesContext = createContext<Messages>(en);

/** The props of the locale provider. */
export interface MessagesProviderProps {
  /** The locale to speak. */
  readonly locale: Locale;
  /** The page below the provider. */
  readonly children: ReactNode;
}

/**
 * Provides the dictionary of one locale to the page (FR-U-14).
 *
 * @param props - The locale and the page.
 * @returns The page, with the dictionary in context.
 */
export function MessagesProvider(props: MessagesProviderProps) {
  const messages = MESSAGES[props.locale];
  return (
    <MessagesContext.Provider value={messages}>
      {props.children}
    </MessagesContext.Provider>
  );
}

/**
 * Reads the active dictionary.
 *
 * @returns The dictionary of the locale the provider chose, or English when
 *   no provider wraps the component.
 */
export function useMessages(): Messages {
  return useContext(MessagesContext);
}
