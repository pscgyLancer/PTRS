// 核心类型定义

/** Agent 事件类型 */
export type AgentEventType = 'text' | 'thinking' | 'tool_use' | 'tool_result' | 'error' | 'done' | 'permission_request' | 'system'

/** Agent 事件 */
export interface AgentEvent {
  type: AgentEventType
  content?: string
  toolName?: string
  toolInput?: unknown
  toolResult?: unknown
  error?: string
  /** 权限请求 ID（仅 permission_request 事件） */
  requestId?: string
  /** 权限请求标题，如 "Agent 想要使用 Bash" */
  permissionTitle?: string
  /** 权限请求工具输入摘要 */
  permissionInputSummary?: string
  /** 成本（美元），仅在 done 事件中返回 */
  costUSD?: number
  /** Token 使用量（input），仅在 done 事件中返回 */
  inputTokens?: number
  /** Token 使用量（output），仅在 done 事件中返回 */
  outputTokens?: number
  /** API 重试信息（仅 system 事件） */
  retryInfo?: {
    attempt: number
    maxRetries: number
    retryDelayMs: number
    errorStatus: number
    error: string
  }
}

/** 权限模式 */
export type PermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan'

/** 权限处理结果 */
export type PermissionResult = {
  behavior: 'allow'
  updatedInput?: Record<string, unknown>
} | {
  behavior: 'deny'
  message: string
}

/** 权限处理回调 - 返回 Promise，由 Engine 注入 */
export type PermissionHandler = (
  toolName: string,
  input: Record<string, unknown>,
  options: {
    title?: string
    displayName?: string
    requestId: string
  }
) => Promise<PermissionResult>

/** MCP 服务器配置 */
export type McpServerConfig =
  | { type?: 'stdio'; command: string; args?: string[]; env?: Record<string, string> }
  | { type: 'sse'; url: string; headers?: Record<string, string> }
  | { type: 'http'; url: string; headers?: Record<string, string> }

/** Agent 配置 */
export interface AgentConfig {
  model?: string
  systemPrompt?: string | { type: 'preset'; preset: 'claude_code'; append?: string }
  maxTokens?: number
  settingSources?: ('user' | 'project' | 'local')[]
  /** 权限配置（与 Claude Code settings.json 结构完全一致） */
  permissions?: {
    allow?: string[]
    deny?: string[]
    ask?: string[]
    /** 默认权限模式 */
    defaultMode?: PermissionMode
  }
  /** 跳过危险模式权限提示 */
  skipDangerousModePermissionPrompt?: boolean
  /** MCP 服务器配置 */
  mcpServers?: Record<string, McpServerConfig>
}

/** Agent 接口 */
export interface Agent {
  readonly name: string
  chat(
    prompt: string,
    sessionId: string | null,
    onEvent: (event: AgentEvent) => void,
    attachments?: Attachment[],
    options?: { model?: string; cwd?: string }
  ): Promise<{ sessionId: string; result: string }>
  clearSession?(sessionId: string): void
  listSessions?(ctx?: unknown): Promise<AgentSessionInfo[]>
  setCwd?(cwd: string): void
  /** 获取 skill 目录列表（可选，默认使用 .claude/skills） */
  getSkillDirs?(workDir: string): string[]
  setModel?(model: string): void
  setPermissionMode?(mode: PermissionMode): void
  setPermissionHandler?(handler: PermissionHandler): void
  setMcpServers?(servers: Record<string, McpServerConfig>): void
  getMcpServers?(): Record<string, McpServerConfig> | undefined
}

/** 附件类型 */
export interface Attachment {
  type: 'image' | 'file'
  /** 文件名 */
  name: string
  /** MIME 类型 */
  mimeType: string
  /** base64 编码的数据 */
  data: string
}

/** Platform 消息 */
export interface PlatformMessage {
  platform: string
  chatId: string
  userId: string
  content: string
  messageId?: string
  replyTo?: string
  /** 标记此消息来自 InlineKeyboard 回调（翻页等场景应编辑原消息而非发新消息） */
  isCallback?: boolean
  /** 附件列表（图片、文件） */
  attachments?: Attachment[]
}

/** 流式发送控制器 */
export interface StreamingController {
  update(text: string): Promise<void>
  /** 追加工具使用通知到卡片（可选，不支持则忽略） */
  appendToolUse?(toolName: string): Promise<void>
  /** 发送独立消息（用于多段内容分别显示） */
  sendMessage?(text: string): Promise<void>
  end(): Promise<void>
}

/** Platform 接口 */
export interface Platform {
  readonly name: string
  /** 平台是否支持流式更新（编辑同一条消息或服务端流式控制器）。
   *  false 表示该平台只能"一发即定"，engine 会跳过中间增量、仅在 done 时发一条完整消息。默认视为 true。 */
  readonly supportsStreaming?: boolean
  start(handler: MessageHandler): Promise<void>
  /** 发送消息，返回 messageId */
  send(chatId: string, text: string, options?: SendOptions): Promise<string>
  /** 编辑已有消息（用于 InlineKeyboard 回调翻页等场景） */
  editMessage?(chatId: string, messageId: string, text: string, options?: SendOptions): Promise<void>
  /** 删除消息 */
  deleteMessage?(chatId: string, messageId: string): Promise<void>
  /** 发送可折叠消息（用于 thinking、tool_use 等辅助信息），返回 messageId */
  sendCollapsible?(chatId: string, title: string, content: string, options?: SendOptions): Promise<string>
  sendStreaming?(chatId: string, options?: SendOptions): Promise<StreamingController>
  sendHelpCard?(chatId: string, groupKey?: string): Promise<void>
  /** 发送交互式帮助菜单（Telegram 用 InlineKeyboard） */
  sendHelpMenu?(chatId: string, groupKey?: string, messageId?: string): Promise<void>
  /** 设置/移除底部快捷键盘 */
  setMenu?(chatId: string, action: 'set' | 'remove'): Promise<void>
  /** 以平台原生卡片样式发送命令结果（飞书用卡片，其他平台可不实现） */
  sendCommandCard?(chatId: string, command: string, args?: string): Promise<boolean>
  /** 发送图片 */
  sendImage?(chatId: string, imageData: Buffer, caption?: string, filename?: string): Promise<void>
  /** 发送文件 */
  sendFile?(chatId: string, fileData: Buffer, filename: string, caption?: string): Promise<void>
  react(chatId: string, messageId: string, emoji: string): Promise<string | void>
  unreact?(chatId: string, messageId: string, reactionId?: string): Promise<void>
  indicateTyping?(chatId: string): Promise<void>
  stop?(): Promise<void>
  /** 设置卡片数据提供者（由 Engine 调用） */
  setCardDataProvider?(provider: CardDataProvider): void
  /** 注册动态命令到平台命令菜单（skills、MCP 等） */
  registerDynamicCommands?(commands: Array<{ command: string; description: string }>): Promise<void>
}

/** 消息处理器 */
export type MessageHandler = (msg: PlatformMessage) => Promise<void>

/** Inline Keyboard 按钮 */
export interface InlineKeyboardButton {
  text: string
  callbackData?: string
  url?: string
}

/** Inline Keyboard 行 */
export type InlineKeyboardRow = InlineKeyboardButton[]

/** 发送选项 */
export interface SendOptions {
  parseMode?: 'Markdown' | 'HTML' | 'text'
  replyTo?: string
  inlineKeyboard?: InlineKeyboardRow[]
}

/** Platform 配置基类 */
export interface PlatformConfigBase {
  enabled?: boolean
  allowedUsers?: string[]
}

/** Telegram 配置 */
export interface TelegramConfig extends PlatformConfigBase {
  token: string
  /** 代理地址，如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080 */
  proxy?: string
  /** 平台级 UI 覆盖（覆盖全局 ui.thinking 等） */
  ui?: PlatformUIOverride
}

/** 飞书配置 */
export interface FeishuConfig extends PlatformConfigBase {
  appId: string
  appSecret: string
  /** 平台级 UI 覆盖（覆盖全局 ui.thinking 等） */
  ui?: PlatformUIOverride
}

/** 个人微信（ilink bot）配置 */
export interface WeixinConfig extends PlatformConfigBase {
  /** ilink bot Bearer token（必填） */
  token: string
  /** ilink API base URL，默认 https://ilinkai.weixin.qq.com */
  baseUrl?: string
  /** CDN base URL，默认 https://novac2c.cdn.weixin.qq.com/c2c */
  cdnBaseUrl?: string
  /** 路由 tag（可选） */
  routeTag?: string
  /** 账号标签（用于状态目录隔离），默认 default */
  accountId?: string
  /** 长轮询超时（毫秒），默认 35000 */
  longPollTimeoutMs?: number
  /** HTTP 代理（仅 ilink API 使用，CDN 始终直连） */
  proxy?: string
  /** 平台级 UI 覆盖（注意：微信目前不渲染 thinking 块，此字段当前无实际效果，保留以备未来扩展） */
  ui?: PlatformUIOverride
}

/** 项目配置 */
export interface ProjectConfig {
  platform: string
  workDir: string
}

/** 模型选项 */
export interface ModelOption {
  key: string
  label: string
}

/** Claude 思考过程（extended thinking）配置 */
export interface ClaudeThinkingConfig {
  /**
   * 思考模式：
   * - 'adaptive': 模型自适应决定（默认）。简单问题模型可能不思考 → 没有折叠面板
   * - 'enabled': 强制启用，使用 budgetTokens 预算（适合 IM 场景测试折叠效果）
   * - 'disabled': 关闭思考
   */
  mode?: 'adaptive' | 'enabled' | 'disabled'
  /** 仅 mode='enabled' 时使用，默认 8000 */
  budgetTokens?: number
}

/** Claude 专属配置 */
export interface ClaudeConfig {
  /** Claude 可选模型列表 */
  models?: ModelOption[]
  /** 思考过程配置 */
  thinking?: ClaudeThinkingConfig
}

/** Codex Agent 配置 */
export interface CodexConfig {
  model?: string
  /** codex 模式: suggest | auto-edit | full-auto | yolo */
  mode?: string
  reasoningEffort?: string
  /** Codex 可选模型列表 */
  models?: ModelOption[]
}

/** 流式输出配置（飞书+TG 统一） */
export interface StreamingConfig {
  /** 是否启用流式输出（关闭后仅在 done 时发送最终消息），默认 true */
  enabled?: boolean
  /** 流式更新节流间隔（ms），默认 150 */
  intervalMs?: number
}

/** 消息底部 footer 配置（飞书+TG 统一） */
export interface FooterConfig {
  /** 是否显示 footer，默认 true */
  enabled?: boolean
  /** 显示当前状态（🤔 思考中 / 🛠 调用工具 / 💬 生成中 / ✅ 完成），默认 true */
  status?: boolean
  /** 显示耗时，默认 true */
  elapsed?: boolean
  /** 显示模型名，默认 true */
  model?: boolean
  /** 显示工作目录名，默认 true */
  workDir?: boolean
  /** 完成时显示成本/Token 用量，默认 true */
  cost?: boolean
}

/** 思考过程展示配置（飞书+TG 统一，可被平台级覆盖） */
export interface ThinkingConfig {
  /** 是否展示思考过程，默认 true */
  enabled?: boolean
  /** 是否使用可折叠面板（飞书 collapsible_panel / TG <blockquote expandable>），默认 true */
  collapsible?: boolean
  /** 思考内容最大字符长度（超出截断），默认 1500 */
  maxLength?: number
  /**
   * 仅收到加密签名（无明文 thinking_delta，例如 Claude 4 默认 / display:"omitted" /
   * redacted_thinking / 第三方网关脱敏）时如何渲染，默认 'hide'：
   * - 'hide'        完全不渲染思考块（参考 lobehub：没明文就不展示）
   * - 'placeholder' 渲染占位文字 "_（模型未返回思考过程明文，已加密保护）_"
   * - 'badge'       仅渲染标题（如"思考了 X.Xs"），不带正文
   */
  encryptedFallback?: 'hide' | 'placeholder' | 'badge'
}

/** 平台级 UI 覆盖（目前仅支持 thinking，按需扩展） */
export interface PlatformUIOverride {
  thinking?: ThinkingConfig
}

/** 工具汇总配置 */
export interface ToolSummaryConfig {
  /** 完成后是否追加"使用工具汇总"折叠卡片，默认 true */
  enabled?: boolean
  /** 是否折叠展示（飞书 collapsible_panel / TG blockquote expandable），默认 true */
  collapsible?: boolean
  /** 最多显示的工具条目数（超出会显示"已省略 N 个"），默认 8 */
  maxTools?: number
  /** 单条工具的 input 最大字符长度（超出截断），默认 1200 */
  maxInputLength?: number
  /** 单条工具的 output 最大字符长度（超出截断），默认 1200 */
  maxOutputLength?: number
}

/** UI 配置（统一 streaming/footer/thinking/toolSummary） */
export interface UIConfig {
  streaming?: StreamingConfig
  footer?: FooterConfig
  thinking?: ThinkingConfig
  toolSummary?: ToolSummaryConfig
}

/** 应用配置 */
export interface AppConfig {
  /** Agent 类型: claude | codex，默认 claude */
  agentType?: 'claude' | 'codex'
  agent: AgentConfig
  /** Claude 专属配置 */
  claude?: ClaudeConfig
  /** Codex 专属配置 */
  codex?: CodexConfig
  platforms: {
    telegram?: TelegramConfig
    feishu?: FeishuConfig
    weixin?: WeixinConfig
  }
  projects: ProjectConfig[]
  /** UI 配置（流式输出/footer/thinking，飞书与 Telegram 统一） */
  ui?: UIConfig
  /** 日志级别：debug | info | warn | error */
  logLevel?: 'debug' | 'info' | 'warn' | 'error'
}

/** 会话状态 */
export interface Session {
  chatId: string
  platform: string
  projectId: string
  agentSessionId: string | null
  createdAt: Date
  updatedAt: Date
}

/** Agent 会话信息 */
export interface AgentSessionInfo {
  id: string
  summary: string
  messageCount: number
  modifiedAt: Date
}

/** 目录卡片数据 */
export interface DirCardData {
  currentDir: string
  history: string[]
}

/** 状态卡片数据 */
export interface StatusCardData {
  model: string
  mode: string
  workDir: string
  platformNames: string[]
  sessionCount: number
  uptime: number // 运行时间（秒）
  agentName: string
  availableModels: Array<{ key: string; label: string }>
}

/** 会话列表卡片数据 */
export interface SessionListCardData {
  agentName: string
  total: number
  page: number
  totalPages: number
  sessions: Array<{
    id: string
    summary: string
    messageCount: number
    modifiedAt: Date
    isActive: boolean
  }>
}

/** 技能卡片数据 */
export interface SkillsCardData {
  builtinTools: string[]
  projectSkills: { name: string; description: string }[]
  globalSkills: { name: string; description: string }[]
  projectDir: string
  globalDir: string
}

/** MCP 卡片数据 */
export interface McpCardData {
  enabled: boolean
  servers: Array<{
    name: string
    type: string   // stdio | sse | http
    detail: string // command 或 url
    isEnabled: boolean
  }>
}

/** 卡片数据提供者（由 Engine 实现，Platform 调用） */
export interface CardDataProvider {
  getDirCardData(chatId: string): DirCardData
  getStatusCardData(chatId: string): StatusCardData
  getSessionListCardData(chatId: string, page?: number): Promise<SessionListCardData>
  getSkillsCardData(chatId: string): Promise<SkillsCardData>
  getMcpCardData(chatId: string): McpCardData
}

/** 命令类型 */
export type CommandType =
  | 'clear'
  | 'mode'
  | 'model'
  | 'help'
  | 'status'
  | 'new'
  | 'sessions'
  | 'stop'
  | 'dir'
  | 'skills'
  | 'switch'
  | 'menu'
  | 'mcp'
  | 'whoami'
  | 'chatlog'
  | 'agent'
  | 'git_push'
  | 'restart'
  | 'reload'
  | 'loop'

/** 命令解析结果 */
export interface ParsedCommand {
  isCommand: boolean
  type?: CommandType
  args?: string
}
