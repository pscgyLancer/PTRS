// 消息处理引擎

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, unlinkSync, watch, type FSWatcher } from 'fs'
import { execSync, spawn } from 'child_process'
import { fileURLToPath } from 'url'
import { isAbsolute, resolve, join } from 'path'
import { homedir } from 'os'
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'http'
import type { Agent, Platform, PlatformMessage, AppConfig, PermissionMode, PermissionResult, StreamingController, DirCardData, StatusCardData, SessionListCardData, SkillsCardData, McpCardData, AgentEvent, McpServerConfig, UIConfig, ThinkingConfig, PlatformUIOverride, Attachment } from './types.js'
import { SessionManager } from './session.js'
import { parseCommand, getHelpText, isPublicCommand } from './command.js'
import { loadConfig } from '../config/index.js'
import { logger } from '../utils/logger.js'
import { DirHistory } from './dir-history.js'
import { SkillRegistry, buildSkillInvocationPrompt, type Skill } from './skill.js'

/**
 * 把毫秒格式化为 "X.Xs" 或 "Mm Ss"（参考 openclaw-lark/builder.ts:180-183）。
 * <60s 保留一位小数；>=60s 拆成分秒。
 */
function formatElapsed(ms: number): string {
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const m = Math.floor(seconds / 60)
  const s = Math.round(seconds % 60)
  return `${m}m ${s}s`
}

/**
 * AI 回复消息底部的快捷操作按钮（Telegram InlineKeyboard）
 * 二维数组：每个子数组是一行按钮
 * - label: 按钮显示文本
 * - data:  点击后发送的命令（/command 格式，支持内置命令和 skill）
 */
const REPLY_QUICK_ACTIONS = [
  [
    { label: '🔍 Codex审查', data: '/codex 审查这一次修改' },
    { label: '🧠 反思进化', data: '/learn' },
    { label: '📦 提交推送', data: '/git-push' },
  ],
  [
    { label: '💾 保存记忆', data: '/remember' },
    { label: '📊 当前状态', data: '/status' },
    { label: '🆕 新建会话', data: '/new' },
  ],
]

/** 解析后的思考过程配置 */
interface ResolvedThinking {
  enabled: boolean
  collapsible: boolean
  maxLength: number
  encryptedFallback: 'hide' | 'placeholder' | 'badge'
}

/** 解析后的 UI 配置（保证字段都有值） */
interface ResolvedUI {
  streaming: { enabled: boolean; intervalMs: number }
  footer: { enabled: boolean; status: boolean; elapsed: boolean; model: boolean; workDir: boolean; cost: boolean }
  thinking: ResolvedThinking
  toolSummary: {
    enabled: boolean
    collapsible: boolean
    maxTools: number
    maxInputLength: number
    maxOutputLength: number
  }
}

/** 引擎配置 */
export interface EngineConfig {
  appConfig: AppConfig & { projects: { platform: string; workDir: string }[] }
  agents: Map<string, Agent>
  platforms: Map<string, Platform>
}

/** CLI send 请求体 */
export interface SendRequest {
  message?: string
  images?: Array<{ data: string; fileName: string; mimeType: string }>
  files?: Array<{ data: string; fileName: string; mimeType: string }>
  targetChat?: { platform: string; chatId: string }
}

/** 每个对话独立的统一消息状态 */
interface ChatMessageState {
  thinkingContent: string
  thinkingStartTime?: Date
  /** 思考结束时间（首个 text/tool 事件到达时冻结） */
  thinkingEndTime?: Date
  startTime?: Date
  visibleTools: Array<{ name: string; description: string; status: 'pending' | 'done'; input?: string; addedAt: number }>
  completedTools: Array<{ name: string; description: string; input?: string; result?: string; timestamp?: Date }>
  textContent: string
  model?: string
  workDir?: string
  messageId?: string
  lastSentContent: string
  hasSentFinal: boolean
  hasShownError: boolean
  editPromiseChain: Promise<void>
  editThrottleTimer?: ReturnType<typeof setTimeout>
  hasPendingEdit: boolean
  lastEditTime: number
}

/** 消息引擎 */
export class Engine {
  private sessions: SessionManager
  private agents: Map<string, Agent>
  private platforms: Map<string, Platform>
  private appConfig: AppConfig
  private currentMode: PermissionMode
  private currentModel: string
  private currentWorkDir: string
  private baseWorkDir: string
  private dirHistory: DirHistory
  private activeChats: Set<string>
  private skills: SkillRegistry
  private startTime: Date
  private outboxDir: string
  private outboxWatcher?: FSWatcher
  /** 当前激活的 agent 名称（支持运行时切换） */
  private activeAgentName: string
  /** 正在处理的 outbox 文件（防止 fs.watch 重复触发） */
  private outboxProcessing = new Set<string>()
  /** outbox 当前关联的 chatId（最近一次对话的 chat） */
  private lastChatContext?: { platform: string; chatId: string }
  /** session ID 到 chatContext 的映射（用于并发场景下的精确路由） */
  private sessionToChatContext = new Map<string, { platform: string; chatId: string }>()
  /** 内嵌 API Server（供 CLI send 使用） */
  private apiServer?: Server
  private ptrsDir: string
  /** 待处理的权限请求 */
  private pendingPermissions = new Map<string, {
    resolve: (result: PermissionResult) => void
    platform: string
    chatId: string
  }>()
  /** 本次会话自动允许所有权限的 chat（用户点了”允许所有”后记录） */
  private autoApproveChats = new Set<string>()
  /** 当前活跃的 chatKey（用于生成独立 outbox 目录） */
  private activeChatKey?: string
  /** per-chat 模型设置（chatKey → model） */
  private chatModels = new Map<string, string>()
  /** per-chat 工作目录设置（chatKey → workDir） */
  private chatWorkDirs = new Map<string, string>()
  /** per-chat 累计 token 使用量（chatKey → { inputTokens, outputTokens }） */
  private chatTokenUsage = new Map<string, { inputTokens: number; outputTokens: number; lastInputTokens: number }>()
  /** 用户添加的自定义模型列表（持久化到 .ptrs/models.json） */
  private savedModels: string[] = []
  /** 所有已发现的 MCP 服务器配置（从 settings 加载） */
  private allMcpServers: Record<string, McpServerConfig> = {}
  /** 被禁用的 MCP 服务器名称（持久化） */
  private disabledMcpServers = new Set<string>()
  /** 解析后的 UI 配置（流式/footer/thinking） */
  private uiConfig: ResolvedUI
  /**
   * 入站消息聚合策略：等文字到达才 flush。
   *
   * 解决"图文必须分开发"导致多图丢失的问题：
   * - 收到附件（无文字）：进 buffer，不派发，等用户的文字描述
   * - 收到文字：合并所有累积附件 + 当前文字 → 一次性派发
   * - 纯文字（buffer 空）：直接派发，零延迟
   * - 兜底：附件在 buffer 中驻留超过 TAIL_MS 自动 flush（防止只发图不发文字时内存泄漏）
   */
  private static readonly INCOMING_MERGE_TAIL_MS = 5 * 60 * 1000
  /** 入站消息缓冲区：key = `${platform}:${chatId}:${userId}` */
  private incomingBuffers = new Map<string, {
    firstMsg: PlatformMessage
    texts: string[]
    attachments: Attachment[]
    timer?: ReturnType<typeof setTimeout>
  }>()
  /** 每个平台的有效 thinking 配置（global + 平台 override 合并后的结果） */
  private platformThinking = new Map<string, ResolvedThinking>()
  /** Claude 默认模型列表（配置未指定时的回退） */
  private static readonly DEFAULT_CLAUDE_MODELS = [
    { key: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
    { key: 'claude-opus-4-6', label: 'Opus 4.6' },
    { key: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5' },
  ]
  /** Codex 默认模型列表（配置未指定时的回退） */
  private static readonly DEFAULT_CODEX_MODELS = [
    { key: 'o4-mini', label: 'O4 Mini' },
    { key: 'o3', label: 'O3' },
    { key: 'gpt-4.1', label: 'GPT-4.1' },
    { key: 'gpt-4.1-mini', label: 'GPT-4.1 Mini' },
    { key: 'gpt-4.1-nano', label: 'GPT-4.1 Nano' },
    { key: 'codex-mini-latest', label: 'Codex Mini' },
  ]
  /** 获取当前 agent 对应的模型列表（优先配置，回退默认） */
  private getBuiltinModels(): Array<{ key: string; label: string }> {
    const agentName = this.getDefaultAgent()?.name
    if (agentName === 'codex') {
      return this.appConfig.codex?.models?.length
        ? this.appConfig.codex.models
        : Engine.DEFAULT_CODEX_MODELS
    }
    return this.appConfig.claude?.models?.length
      ? this.appConfig.claude.models
      : Engine.DEFAULT_CLAUDE_MODELS
  }
  
  constructor(config: EngineConfig) {
    this.sessions = new SessionManager()
    this.agents = config.agents
    this.platforms = config.platforms
    this.appConfig = config.appConfig
    this.uiConfig = Engine.resolveUiConfig(config.appConfig.ui)
    this.rebuildPlatformThinking()
    this.currentMode = config.appConfig.agent.permissions?.defaultMode || 'acceptEdits'
    this.currentModel = config.appConfig.agent.model || (config.appConfig.agentType === 'codex' ? 'o4-mini' : 'claude-sonnet-4-6')
    this.activeAgentName = config.appConfig.agentType || 'claude'
    this.baseWorkDir = config.appConfig.projects[0]?.workDir || process.cwd()
    this.currentWorkDir = this.baseWorkDir

    // 初始化目录历史（按项目分组）
    const projectName = this.getCurrentProject()
    this.dirHistory = new DirHistory()
    const history = this.dirHistory.list(projectName)
    if (history.length > 0) {
      this.currentWorkDir = history[0]
      // 同步 agent cwd 到历史恢复的目录
      for (const [, agent] of this.agents) {
        if (agent.setCwd) agent.setCwd(this.currentWorkDir)
      }
    }
    this.dirHistory.add(projectName, this.currentWorkDir)

    // 初始化 skill 注册表
    this.skills = new SkillRegistry()
    this.skills.setDirs(this.getSkillDirs())

    this.activeChats = new Set()
    this.startTime = new Date()

    // 初始化 outbox 目录并启动监控
    this.outboxDir = join(homedir(), '.ptrs', 'outbox')
    if (!existsSync(this.outboxDir)) {
      mkdirSync(this.outboxDir, { recursive: true })
    }
    this.startOutboxWatcher()

    // 初始化 ptrs 目录 & 恢复 lastChatContext
    this.ptrsDir = join(homedir(), '.ptrs')
    if (!existsSync(this.ptrsDir)) {
      mkdirSync(this.ptrsDir, { recursive: true })
    }
    this.restoreLastChatContext()
    this.loadPerChatSettings()

    // 默认加载并启用所有 MCP 服务器
    this.initMcpServers()

    // 启动内嵌 API Server
    this.startApiServer()

    // 注入权限处理回调到 Agent
    for (const [, agent] of this.agents) {
      if (agent.setPermissionHandler) {
        agent.setPermissionHandler(this.createPermissionHandler())
      }
    }

    logger.info('Engine initialized', {
      model: this.currentModel,
      mode: this.currentMode,
      workDir: this.currentWorkDir,
      project: projectName,
      outboxDir: this.outboxDir,
    })
  }

  /** 获取 skill 目录（从所有 agent 合并） */
  private getSkillDirs(): string[] {
    // 从所有 agent 获取 skill 目录并合并
    const agentDirs: string[] = []
    for (const [, agent] of this.agents) {
      if (agent.getSkillDirs) {
        agentDirs.push(...agent.getSkillDirs(this.currentWorkDir))
      }
    }
    // 去重后返回
    return [...new Set(agentDirs)]
  }

  /** 切换工作目录（同步更新 agent cwd 和 skill dirs） */
  private setWorkDir(dir: string): void {
    this.currentWorkDir = dir
    // 同步 agent cwd
    for (const [, agent] of this.agents) {
      if (agent.setCwd) agent.setCwd(dir)
    }
    // 刷新 skill 目录
    this.skills.setDirs(this.getSkillDirs())
  }

  /** 获取当前项目名称（从 workDir 提取） */
  private getCurrentProject(): string {
    const workDir = this.appConfig.projects[0]?.workDir
    if (!workDir) return 'default'
    // 提取目录名（处理 /path/to/project 或 . 的情况）
    const normalized = workDir.replace(/\\/g, '/')
    const parts = normalized.split('/').filter(p => p && p !== '.')
    return parts.length > 0 ? parts[parts.length - 1] : 'default'
  }

  /** 获取当前激活的 Agent */
  private getDefaultAgent(): Agent | undefined {
    // 优先使用运行时选择的 agent
    const active = this.agents.get(this.activeAgentName)
    if (active) return active
    // 回退：按名称尝试
    const claude = this.agents.get('claude')
    if (claude) return claude
    return this.agents.values().next().value
  }

  /** 获取目录卡片数据（实现 CardDataProvider 接口） */
  getDirCardData(chatId: string): DirCardData {
    const project = this.getCurrentProject()
    const history = this.dirHistory.list(project)
    // 尝试查找 per-chat workDir
    let currentDir = this.currentWorkDir
    for (const [key, val] of this.chatWorkDirs) {
      if (key.endsWith(`:${chatId}`) || key === chatId) {
        currentDir = val
        break
      }
    }
    return {
      currentDir,
      history,
    }
  }

  /** 获取状态卡片数据（实现 CardDataProvider 接口） */
  getStatusCardData(chatId: string): StatusCardData {
    const platformNames = Array.from(this.platforms.keys())
    const sessionCount = this.sessions.size
    const uptime = Math.floor((Date.now() - this.startTime.getTime()) / 1000)

    // 尝试查找 per-chat model（chatId 可能带 platform 前缀，也可能不带）
    let model = this.currentModel
    let workDir = this.currentWorkDir
    for (const [key, val] of this.chatModels) {
      if (key.endsWith(`:${chatId}`) || key === chatId) {
        model = val
        break
      }
    }
    for (const [key, val] of this.chatWorkDirs) {
      if (key.endsWith(`:${chatId}`) || key === chatId) {
        workDir = val
        break
      }
    }

    return {
      model,
      mode: this.currentMode,
      workDir,
      platformNames,
      sessionCount,
      uptime,
      agentName: this.getDefaultAgent()?.name || 'claude',
      availableModels: this.getAllModels(),
    }
  }

  /** 获取会话列表卡片数据（实现 CardDataProvider 接口） */
  async getSessionListCardData(chatId: string, page: number = 1): Promise<SessionListCardData> {
    const agent = this.getDefaultAgent()
    const agentName = agent?.name || 'AI'
    const currentSessionId = this.sessions.get('feishu', chatId)?.agentSessionId || null

    // 调用 agent.listSessions() 获取历史会话
    let allSessions: SessionListCardData['sessions'] = []
    if (agent?.listSessions) {
      const raw = await agent.listSessions()
      allSessions = raw.map(s => ({
        id: s.id,
        summary: s.summary,
        messageCount: s.messageCount,
        modifiedAt: s.modifiedAt,
        isActive: s.id === currentSessionId,
      }))
    }

    const pageSize = 10
    const total = allSessions.length
    const totalPages = Math.max(1, Math.ceil(total / pageSize))
    const safePage = Math.min(Math.max(1, page), totalPages)
    const start = (safePage - 1) * pageSize
    const sessions = allSessions.slice(start, start + pageSize)

    return {
      agentName,
      total,
      page: safePage,
      totalPages,
      sessions,
    }
  }

  /** 获取技能卡片数据 */
  async getSkillsCardData(_chatId: string): Promise<SkillsCardData> {
    const skills = await this.skills.listAll()

    // 获取 skill 目录（从 agent 获取）
    const skillDirs = this.getSkillDirs()
    const projectDir = skillDirs[0] || ''
    const globalDir = skillDirs[1] || ''

    // 使用路径比较过滤（统一小写比较，兼容 Windows）
    const normalizePath = (p: string) => p.toLowerCase().replace(/\\/g, '/')
    const projectSkills = skills
      .filter(s => projectDir && normalizePath(s.source).startsWith(normalizePath(projectDir)))
      .map(s => ({ name: s.name, description: s.description }))
    const globalSkills = skills
      .filter(s => globalDir && normalizePath(s.source).startsWith(normalizePath(globalDir)))
      .map(s => ({ name: s.name, description: s.description }))

    return { builtinTools: [], projectSkills, globalSkills, projectDir, globalDir }
  }

  /** 获取 MCP 卡片数据 */
  getMcpCardData(_chatId: string): McpCardData {
    const servers = Object.entries(this.allMcpServers).map(([name, config]) => {
      let type = 'stdio'
      let detail = ''
      if ('command' in config) {
        type = 'stdio'
        detail = config.command + (config.args?.length ? ' ' + config.args.join(' ') : '')
      } else if ('url' in config) {
        type = config.type || 'sse'
        detail = config.url
      }
      return {
        name,
        type,
        detail,
        isEnabled: !this.disabledMcpServers.has(name),
      }
    })
    const activeCount = servers.filter(s => s.isEnabled).length
    return {
      enabled: activeCount > 0,
      servers,
    }
  }

  /** 创建权限处理回调（注入到 Agent） */
  private createPermissionHandler() {
    return async (
      toolName: string,
      input: Record<string, unknown>,
      options: { title?: string; displayName?: string; requestId: string }
    ): Promise<PermissionResult> => {
      // 检查是否是受保护目录（即使在 bypassPermissions 模式下也需要授权）
      const filePath = (input?.file_path as string) || (input?.path as string) || ''
      const isProtectedPath = filePath.includes('.claude/skills') || filePath.includes('.codex/skills')

      // 如果当前模式为 bypassPermissions 且不是受保护目录，自动通过
      if (this.currentMode === 'bypassPermissions' && !isProtectedPath) {
        logger.debug('Auto-approving (bypassPermissions mode)', { tool: toolName, filePath })
        return { behavior: 'allow' }
      }

      if (!this.lastChatContext) {
        return { behavior: 'deny', message: 'No active chat context' }
      }
      const { platform: platformName, chatId } = this.lastChatContext
      const chatKey = `${platformName}:${chatId}`

      // 如果用户已选择"允许所有"（本次会话），自动通过
      if (this.autoApproveChats.has(chatKey) && !isProtectedPath) {
        logger.debug('Auto-approving (session allow-all)', { tool: toolName })
        return { behavior: 'allow' }
      }

      const platform = this.platforms.get(platformName)
      if (!platform) {
        return { behavior: 'deny', message: 'Platform not found' }
      }

      const requestId = options.requestId
      const title = options.title || `Agent 想要使用 ${toolName}`
      const inputSummary = this.summarizeToolInput(toolName, input)

      // 发送权限请求按钮
      let text = `⚠️ *权限请求*`
      if (isProtectedPath) {
        text += `\n\n🔒 受保护目录访问`
      }
      text += `\n\n${title}`
      if (inputSummary) {
        text += `\n\n\`${inputSummary}\``
      }
      text += `\n\n回复 允许 / 拒绝 / 允许所有 (本次会话不再提醒) 。`

      const keyboard = [
        [
          { text: '允许', callbackData: `perm:allow:${requestId}` },
          { text: '拒绝', callbackData: `perm:deny:${requestId}` },
        ],
        [
          { text: '允许所有 (本次会话)', callbackData: `perm:allowAll:${requestId}` },
        ],
      ]

      await platform.send(chatId, text, { parseMode: 'Markdown', inlineKeyboard: keyboard })

      // 等待用户响应
      return new Promise<PermissionResult>((resolve) => {
        this.pendingPermissions.set(requestId, { resolve, platform: platformName, chatId })
      })
    }
  }

  /** 生成工具输入摘要 */
  private summarizeToolInput(toolName: string, input: Record<string, unknown>): string {
    switch (toolName) {
      case 'Read': case 'Edit': case 'Write':
        return (input.file_path as string) || ''
      case 'Bash':
        return (input.command as string) || ''
      case 'Grep':
        return (input.pattern as string) || ''
      case 'Glob':
        return (input.pattern as string) || (input.glob_pattern as string) || ''
      default: {
        try { return JSON.stringify(input).slice(0, 200) } catch { return '' }
      }
    }
  }

  /** 处理权限回调（来自按钮点击） */
  private handlePermissionCallback(requestId: string, action: string, chatKey: string): boolean {
    const pending = this.pendingPermissions.get(requestId)
    if (!pending) return false

    this.pendingPermissions.delete(requestId)

    switch (action) {
      case 'allow':
        pending.resolve({ behavior: 'allow' })
        break
      case 'deny':
        pending.resolve({ behavior: 'deny', message: 'User denied this tool use.' })
        break
      case 'allowAll':
        this.autoApproveChats.add(chatKey)
        pending.resolve({ behavior: 'allow' })
        // 自动通过所有已挂起的同 chat 的权限请求
        for (const [id, p] of this.pendingPermissions) {
          if (`${p.platform}:${p.chatId}` === chatKey) {
            this.pendingPermissions.delete(id)
            p.resolve({ behavior: 'allow' })
          }
        }
        logger.info('Auto-approve enabled for session', { chatKey })
        break
      default:
        pending.resolve({ behavior: 'deny', message: 'Unknown action' })
    }
    return true
  }

  /**
   * 平台层入口：聚合短时间内连续到达的图片/文字，再交给 handleMessage。
   *
   * 背景：
   * - 微信：图片与文字必须分两条发送
   * - Telegram / 飞书：多张图片以独立消息推送，caption 只在第一张
   * 旧逻辑下第一张图先抢占 activeChats 锁，后续图片/文字被
   * "当前有对话正在进行" 拒绝 → 用户感觉"只识别第一张图"。
   *
   * 现在按 (platform, chatId, userId) 维度做 debounce 聚合：
   * 每条新消息到达就重置定时器，安静 INCOMING_MERGE_WINDOW_MS 后
   * 把累积的 attachments + 拼接的文本作为一条消息派发。
   *
   * 命令 / 卡片回调 走即时通道，不进入聚合。
   */
  async enqueueIncoming(msg: PlatformMessage): Promise<void> {
    if (this.isInstantInbound(msg)) {
      await this.handleMessage(msg)
      return
    }

    const key = `${msg.platform}:${msg.chatId}:${msg.userId}`
    const hasText = !!(msg.content && msg.content.trim())
    const hasAtt = !!(msg.attachments && msg.attachments.length)

    let buf = this.incomingBuffers.get(key)

    // 快路径：纯文字 & buffer 空 → 零延迟直接派发
    if (!buf && hasText && !hasAtt) {
      await this.handleMessage(msg)
      return
    }

    if (!buf) {
      buf = { firstMsg: msg, texts: [], attachments: [] }
      this.incomingBuffers.set(key, buf)
    }

    if (hasAtt) buf.attachments.push(...(msg.attachments || []))
    if (hasText) buf.texts.push(msg.content.trim())

    // 清掉旧的兜底定时器（任何路径都要重置）
    if (buf.timer) {
      clearTimeout(buf.timer)
      buf.timer = undefined
    }

    if (hasText) {
      // 看到文字 → 立即 flush（合并此前累积的所有附件 + 当前文字）
      void this.flushIncoming(key)
    } else {
      // 仍只有附件 → 不派发，启动兜底定时器防止 buffer 永远不释放
      buf.timer = setTimeout(() => { void this.flushIncoming(key) }, Engine.INCOMING_MERGE_TAIL_MS)
      logger.info('Buffered incoming attachment, waiting for text', {
        platform: msg.platform,
        chatId: msg.chatId,
        attachments: buf.attachments.length,
      })
    }
  }

  /** 命令 / 卡片回调等需要立即处理、不应被聚合的消息 */
  private isInstantInbound(msg: PlatformMessage): boolean {
    if (msg.isCallback) return true
    const c = (msg.content || '').trimStart()
    if (c.startsWith('[callback]') || c.startsWith('[card-act]') || c.startsWith('[card-nav]')) return true
    // 以 / 开头一律即时（命令 / skill / mcp 快捷调用），避免给命令引入 1.5s 延迟
    if (c.startsWith('/')) return true
    return false
  }

  /** 冲刷指定 chat 的入站缓冲，合并后派发到 handleMessage */
  private async flushIncoming(key: string): Promise<void> {
    const buf = this.incomingBuffers.get(key)
    if (!buf) return
    this.incomingBuffers.delete(key)
    if (buf.timer) clearTimeout(buf.timer)

    const merged: PlatformMessage = {
      ...buf.firstMsg,
      content: buf.texts.join('\n'),
      attachments: buf.attachments.length ? buf.attachments : undefined,
    }

    logger.info('Merged incoming messages', {
      platform: merged.platform,
      chatId: merged.chatId,
      texts: buf.texts.length,
      attachments: buf.attachments.length,
    })

    await this.handleMessage(merged)
  }

  /** 处理平台消息 */
  async handleMessage(msg: PlatformMessage): Promise<void> {
    try {
    const platform = this.platforms.get(msg.platform)
    if (!platform) {
      logger.error('Unknown platform', { platform: msg.platform })
      return
    }

    logger.info('Message received', {
      platform: msg.platform,
      chatId: msg.chatId,
      userId: msg.userId,
      content: msg.content.slice(0, 200) + (msg.content.length > 200 ? '...' : '')
    })

    // 公开命令（无需权限检查）
    const preCmd = parseCommand(msg.content)
    if (preCmd.isCommand && isPublicCommand(preCmd.type!)) {
      logger.info('Public command received', { type: preCmd.type, args: preCmd.args })
      await this.handleCommand(msg, preCmd.type!, preCmd.args)
      return
    }

    // 检查用户权限
    const platformConfig = this.appConfig.platforms[msg.platform as 'telegram' | 'feishu']
    if (!platformConfig?.allowedUsers?.length || !platformConfig.allowedUsers.includes(msg.userId)) {
      logger.warn('Access denied', { platform: msg.platform, userId: msg.userId })
      await platform.send(msg.chatId, '无权限访问，你的用户 ID: ' + msg.userId)
      return
    }

    // 处理卡片内执行命令（不发送响应，由卡片回调返回结果）
    if (msg.content.startsWith('[card-act]')) {
      const command = msg.content.replace('[card-act]', '').trim()
      logger.info('Card action command', { command })
      const cmd = parseCommand(command)
      if (cmd.isCommand) {
        // 执行命令但不发送响应
        await this.executeCardAction(msg.platform, msg.chatId, cmd.type!, cmd.args)
      }
      return
    }

    // 处理卡片导航命令（不发送响应）
    if (msg.content.startsWith('[card-nav]')) {
      const command = msg.content.replace('[card-nav]', '').trim()
      logger.info('Card navigation command', { command })
      // 导航命令由卡片回调直接处理，这里只是记录
      return
    }

    // 处理回调命令（来自 InlineKeyboard）
    if (msg.content.startsWith('[callback]')) {
      const callbackContent = msg.content.replace('[callback]', '').trim()
      logger.info('Callback received', { content: callbackContent })

      // 处理权限回调 (perm:allow:xxx / perm:deny:xxx / perm:allowAll:xxx)
      if (callbackContent.startsWith('perm:')) {
        const parts = callbackContent.split(':')
        const action = parts[1]  // allow / deny / allowAll
        const requestId = parts.slice(2).join(':')  // request ID
        const chatKey = `${msg.platform}:${msg.chatId}`
        if (this.handlePermissionCallback(requestId, action, chatKey)) {
          return
        }
      }

      // 处理帮助菜单分组切换 (help:xxx)
      if (callbackContent.startsWith('help:')) {
        const groupKey = callbackContent.replace('help:', '').trim()
        const platform = this.platforms.get(msg.platform)
        if (platform?.sendHelpMenu) {
          await platform.sendHelpMenu(msg.chatId, groupKey, msg.messageId)
          return
        }
      }

      // 处理帮助菜单快捷命令 (act:/xxx)
      if (callbackContent.startsWith('act:')) {
        const actionContent = callbackContent.replace('act:', '').trim()
        const callbackCmd = parseCommand(actionContent)
        if (callbackCmd.isCommand) {
          await this.handleCommand(msg, callbackCmd.type!, callbackCmd.args)
          return
        }
      }

      // 解析回调内容是否为命令
      const callbackCmd = parseCommand(callbackContent)
      if (callbackCmd.isCommand) {
        // 执行命令，不传递给 AI
        await this.handleCommand(msg, callbackCmd.type!, callbackCmd.args)
        return
      }
      // 如果不是命令，作为普通消息处理（去掉 callback 标记）
      msg.content = callbackContent
    }

    // 解析命令
    const cmd = parseCommand(msg.content)
    if (cmd.isCommand) {
      logger.info('Command received', { type: cmd.type, args: cmd.args })
      await this.handleCommand(msg, cmd.type!, cmd.args)
      return
    }

    // 检查是否有活跃的对话（命令不受限制，skill 和普通消息需要排队）
    const chatKey = `${msg.platform}:${msg.chatId}`
    if (this.activeChats.has(chatKey)) {
      logger.warn('Chat already in progress', { chatId: msg.chatId })
      await platform.send(msg.chatId, '⏳ 当前有对话正在进行，请等待完成或使用 /stop 停止')
      return
    }

    // 检查是否是 skill 或 MCP 快捷调用（以 / 开头但不是内置命令）
    if (msg.content.startsWith('/')) {
      const slashCmd = msg.content.slice(1).split(/\s+/)[0]?.replace(/@.*$/, '')

      // MCP 快捷命令: /mcp_<name> → 切换该 MCP 服务器状态
      if (slashCmd?.startsWith('mcp_')) {
        const serverName = slashCmd.slice(4)
        if (serverName in this.allMcpServers) {
          const action = this.disabledMcpServers.has(serverName) ? 'on' : 'off'
          await this.handleCommand(msg, 'mcp', `${action} ${serverName}`)
          return
        }
      }

      // Skill 调用
      const skill = await this.skills.resolve(slashCmd)
      if (skill) {
        await this.handleSkill(msg, skill, msg.content.slice(slashCmd.length + 1).trim())
        return
      }
    }

    // 处理普通对话
    await this.processChat(msg)
    } catch (error) {
      logger.error('handleMessage error', { error: String(error), chatId: msg.chatId })
      const platform = this.platforms.get(msg.platform)
      if (platform && !this.getChatState(msg.chatId).hasShownError) {
        await platform.send(msg.chatId, `❌ 处理消息时出错: ${error}`)
      }
    }
  }

  // ============== 每对话独立的统一消息状态 ==============
  /** 每个 chatId 独立的消息状态（支持多 topic 并发） */
  private chatStates = new Map<string, ChatMessageState>()
  /** 编辑节流间隔（ms），由 ui.streaming.intervalMs 配置 */
  private get editThrottleInterval(): number {
    return this.uiConfig.streaming.intervalMs
  }

  /** 获取指定 chatId 的消息状态（不存在则创建） */
  private getChatState(chatId: string): ChatMessageState {
    let s = this.chatStates.get(chatId)
    if (!s) {
      s = {
        thinkingContent: '',
        thinkingStartTime: undefined,
        thinkingEndTime: undefined,
        startTime: undefined,
        visibleTools: [],
        completedTools: [],
        textContent: '',
        messageId: undefined,
        lastSentContent: '',
        hasSentFinal: false,
        hasShownError: false,
        editPromiseChain: Promise.resolve(),
        editThrottleTimer: undefined,
        hasPendingEdit: false,
        lastEditTime: 0,
      }
      this.chatStates.set(chatId, s)
    }
    return s
  }

  /** 重置并移除指定 chatId 的消息状态 */
  private resetChatState(chatId: string): void {
    const s = this.chatStates.get(chatId)
    if (s?.editThrottleTimer) {
      clearTimeout(s.editThrottleTimer)
    }
    this.chatStates.delete(chatId)
  }

  /** 处理 Agent 事件 */
  private async handleAgentEvent(
    platform: Platform,
    chatId: string,
    event: AgentEvent,
    _streamingController: StreamingController | null,
    accumulatedText: string
  ): Promise<void> {
    const state = this.getChatState(chatId)

    // 非 system 事件到达时，清除 API Retry 条目（重试已恢复）
    if (event.type !== 'system') {
      const retryIdx = state.visibleTools.findIndex(t => t.name === 'API Retry')
      if (retryIdx >= 0) {
        state.visibleTools.splice(retryIdx, 1)
      }
    }

    switch (event.type) {
      case 'text':
        // 文本消息 - 追加到统一状态的文本区域
        if (accumulatedText) {
          // 文本到达，冻结 thinking 计时
          if (state.thinkingStartTime && !state.thinkingEndTime) {
            state.thinkingEndTime = new Date()
          }
          state.textContent = accumulatedText
          await this.editOrSend(platform, chatId)
        }
        break

      case 'thinking':
        // 思考过程 - 即使内容为空也要标记思考已开始（部分模型/网关只返回加密签名，无明文 thinking_delta）
        {
          const isFirstThinking = !state.thinkingStartTime
          if (!state.thinkingStartTime) {
            state.thinkingStartTime = new Date()
          }
          // 新一轮 thinking 到达，清除上一轮的结束时间
          state.thinkingEndTime = undefined
          // 追加 thinking 内容（多段 thinking 可能分多次到达；空内容只用于标记已开始）
          if (event.content) {
            if (state.thinkingContent) {
              state.thinkingContent += event.content
            } else {
              state.thinkingContent = event.content
            }
          }
          logger.debug('Thinking event', {
            isFirstThinking,
            hasMessageId: !!state.messageId,
            thinkingLen: state.thinkingContent.length,
            empty: !event.content,
          })
          // 首次 thinking 强制立即发送，确保在 tool_use 之前显示
          await this.editOrSend(platform, chatId, isFirstThinking)
        }
        break

      case 'tool_use':
        // 工具调用 - 添加到可见工具列表
        // 工具调用到达，冻结 thinking 计时
        if (state.thinkingStartTime && !state.thinkingEndTime) {
          state.thinkingEndTime = new Date()
        }
        logger.debug('Tool use event', { 
          tool: event.toolName, 
          hasMessageId: !!state.messageId,
          visibleToolsCount: state.visibleTools.length 
        })
        if (event.toolName) {
          // 提取 description（如果有）
          let description = ''
          if (event.toolInput && typeof event.toolInput === 'object') {
            const input = event.toolInput as Record<string, unknown>
            if (input.description && typeof input.description === 'string') {
              description = input.description
            }
          }
                
          // 序列化 input
          const inputStr = event.toolInput ? JSON.stringify(event.toolInput) : undefined

          // 添加到可见工具列表（记录添加时间）
          state.visibleTools.push({
            name: event.toolName,
            description,
            status: 'pending',
            input: inputStr,
            addedAt: Date.now(),
          })
          // 智能移除：超过 3 个时，只移除已完成且显示超过 1 秒的工具
          const MIN_DISPLAY_TIME = 1000 // 最少显示 1 秒
          const now = Date.now()
          while (state.visibleTools.length > 3) {
            const oldest = state.visibleTools[0]
            // 如果最早的工具已完成且显示超过 1 秒，则移除
            if (oldest.status === 'done' && (now - oldest.addedAt) >= MIN_DISPLAY_TIME) {
              state.visibleTools.shift()
            } else {
              // 否则暂时允许超过 3 个，保留正在进行的或未显示够时间的工具
              break
            }
          }
                
          await this.editOrSend(platform, chatId)
        }
        break
      
      case 'tool_result':
        // 工具结果 - 找到最近一个 pending 状态的工具，标记为 done
        {
          const result = String(event.toolResult || event.content || '').trim()
                
          // 找到最近一个 pending 状态的工具
          const pendingTool = state.visibleTools.find(t => t.status === 'pending')
          if (pendingTool) {
            pendingTool.status = 'done'
                  
            // 记录到 completedTools（用于 done 时汇总）
            state.completedTools.push({
              name: pendingTool.name,
              description: pendingTool.description,
              input: pendingTool.input,
              result: result || undefined,
              timestamp: new Date(),
            })
          } else {
            logger.warn('Tool result received but no pending tool', { toolName: event.toolName })
          }
                
          await this.editOrSend(platform, chatId)
        }
        break

      case 'permission_request':
        // 权限请求 - 直接处理（在 createPermissionHandler 中）
        logger.info('Permission request', { requestId: event.requestId, tool: event.toolName })
        break

      case 'system':
        // 系统消息（如 API 重试）- 显示在工具区域
        if (event.retryInfo) {
          const { attempt, maxRetries, errorStatus, error, retryDelayMs } = event.retryInfo
          const delaySec = (retryDelayMs / 1000).toFixed(1)
          const description = `${error} (${errorStatus}) · 重试 ${attempt}/${maxRetries} · ${delaySec}s`

          // 查找是否已有 API Retry 条目，有则更新，无则新增
          const existingIdx = state.visibleTools.findIndex(t => t.name === 'API Retry')
          if (existingIdx >= 0) {
            state.visibleTools[existingIdx].description = description
            state.visibleTools[existingIdx].status = 'pending'
          } else {
            state.visibleTools.push({
              name: 'API Retry',
              description,
              status: 'pending',
              addedAt: Date.now(),
            })
          }
          await this.editOrSend(platform, chatId)
        }
        break

      case 'error':
        // 错误信息 - 直接展示
        const errorMsg = event.error || event.content || 'unknown'
        logger.error('Agent event error', { error: errorMsg })
        state.hasShownError = true
        await platform.send(chatId, `❌ 错误: ${errorMsg}`)
        break

      case 'done':
        // 最终消息：编辑统一消息为最终版本，发送工具汇总
        if (!state.hasSentFinal) {
          state.hasSentFinal = true
          // 清除待处理的节流定时器
          if (state.editThrottleTimer) {
            clearTimeout(state.editThrottleTimer)
            state.editThrottleTimer = undefined
          }
          // 等待所有排队中的编辑完成
          await state.editPromiseChain
          await this.sendFinalSummaryMessage(platform, chatId, event)
        }
        break
    }
  }



  /** 解析 UI 配置（保证字段都有值） */
  private static resolveUiConfig(ui?: UIConfig): ResolvedUI {
    return {
      streaming: {
        enabled: ui?.streaming?.enabled ?? true,
        intervalMs: ui?.streaming?.intervalMs ?? 200,
      },
      footer: {
        enabled: ui?.footer?.enabled ?? true,
        status: ui?.footer?.status ?? true,
        elapsed: ui?.footer?.elapsed ?? true,
        model: ui?.footer?.model ?? true,
        workDir: ui?.footer?.workDir ?? true,
        cost: ui?.footer?.cost ?? true,
      },
      thinking: Engine.resolveThinkingConfig(ui?.thinking),
      toolSummary: {
        enabled: ui?.toolSummary?.enabled ?? true,
        collapsible: ui?.toolSummary?.collapsible ?? true,
        maxTools: ui?.toolSummary?.maxTools ?? 8,
        maxInputLength: ui?.toolSummary?.maxInputLength ?? 1200,
        maxOutputLength: ui?.toolSummary?.maxOutputLength ?? 1200,
      },
    }
  }

  /** 解析 thinking 配置：override（平台级）覆盖 global，再补默认值 */
  private static resolveThinkingConfig(global?: ThinkingConfig, override?: ThinkingConfig): ResolvedThinking {
    return {
      enabled: override?.enabled ?? global?.enabled ?? true,
      collapsible: override?.collapsible ?? global?.collapsible ?? true,
      maxLength: override?.maxLength ?? global?.maxLength ?? 1500,
      encryptedFallback: override?.encryptedFallback ?? global?.encryptedFallback ?? 'hide',
    }
  }

  /** 重新计算每个平台的有效 thinking 配置（global + 平台 override） */
  private rebuildPlatformThinking(): void {
    this.platformThinking.clear()
    const globalT = this.appConfig.ui?.thinking
    const platforms = this.appConfig.platforms || {}
    for (const name of Object.keys(platforms) as Array<keyof typeof platforms>) {
      const p = platforms[name] as { ui?: PlatformUIOverride } | undefined
      this.platformThinking.set(
        name as string,
        Engine.resolveThinkingConfig(globalT, p?.ui?.thinking)
      )
    }
  }

  /** 取指定平台的有效 thinking 配置（无平台覆盖时回退全局解析结果） */
  private getThinkingCfg(platformName: string): ResolvedThinking {
    return this.platformThinking.get(platformName) ?? this.uiConfig.thinking
  }

  /** 当前消息状态对应的状态标签（仅流式过程中显示，最终消息隐藏） */
  private getStatusLabel(state: ChatMessageState, isFinal = false): string {
    if (isFinal) return ''
    if (state.visibleTools.some(t => t.name === 'API Retry')) return 'API 重试中'
    if (state.visibleTools.some(t => t.status === 'pending')) return '调用工具中'
    if (state.textContent) return '生成中'
    return '思考中'
  }

  /** 构建统一 footer 主行纯文本（状态 · 耗时 · 模型 · 目录） */
  private buildFooterPlain(state: ChatMessageState, opts: { isFinal?: boolean } = {}): string {
    const cfg = this.uiConfig.footer
    if (!cfg.enabled) return ''
    const parts: string[] = []
    if (cfg.status) {
      const label = this.getStatusLabel(state, opts.isFinal)
      if (label) parts.push(label)
    }
    if (cfg.elapsed && state.startTime) {
      const elapsedSec = (Date.now() - state.startTime.getTime()) / 1000
      if (elapsedSec >= 0.05) parts.push(`耗时 ${elapsedSec.toFixed(1)}s`)
    }
    if (cfg.model && state.model) parts.push(state.model)
    if (cfg.workDir && state.workDir) {
      const dirName = state.workDir.replace(/\\/g, '/').split('/').filter(Boolean).pop() || ''
      if (dirName) parts.push(dirName)
    }
    return parts.join(' · ')
  }

  /** 构建 footer 第二行：token 用量 / 成本（仅 isFinal 时使用） */
  private buildCostLinePlain(costUSD?: number, inputTokens?: number, outputTokens?: number): string {
    if (!this.uiConfig.footer.cost) return ''
    const parts: string[] = []
    const fmt = (n: number) => {
      if (n >= 10000) return `${(n / 1000).toFixed(0)}k`
      if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
      return `${n}`
    }
    if ((inputTokens && inputTokens > 0) || (outputTokens && outputTokens > 0)) {
      parts.push(`↑ ${fmt(inputTokens || 0)} ↓ ${fmt(outputTokens || 0)}`)
    }
    if (costUSD !== undefined && costUSD > 0) {
      parts.push(`$${costUSD.toFixed(4)}`)
    }
    return parts.join(' · ')
  }

  /** 构建 TG 思考过程区块（HTML，带预算控制） */
  private buildThinkingHtml(state: ChatMessageState, budget: number): string {
    const cfg = this.getThinkingCfg('telegram')
    if (!cfg.enabled || !state.thinkingStartTime || budget < 60) return ''
    // 思考块刚开始但 thinking_delta 尚未到达时不渲染，避免闪烁
    // 只有 thinking 块结束（出现 text/tool 或对话完成）后仍为空才视为"模型未返回明文"
    const blockEnded = !!state.thinkingEndTime || state.hasSentFinal
    const hasPlain = !!state.thinkingContent
    if (!hasPlain && !blockEnded) return ''

    const title = this.getThinkingTitle(state).zh

    // 加密兜底分支：模型只下发了 signature，没有明文 thinking_delta
    if (!hasPlain) {
      switch (cfg.encryptedFallback) {
        case 'hide':
          return ''
        case 'badge':
          // 仅渲染标题（斜体），不带正文 blockquote
          return `<i>💭 ${this.escapeHtml(title)}</i>`
        case 'placeholder':
        default: {
          const escaped = this.escapeHtml('（模型未返回思考过程明文，已加密保护）')
          const tag = cfg.collapsible ? '<blockquote expandable>' : '<blockquote>'
          return `${tag}${title}\n${escaped}</blockquote>`
        }
      }
    }

    // 正常路径：有明文
    const escaped = this.escapeHtml(state.thinkingContent)
    const maxLen = Math.min(Math.max(budget, 100), cfg.maxLength)
    const truncated = escaped.length > maxLen ? escaped.slice(0, maxLen) + '...' : escaped
    const tag = cfg.collapsible ? '<blockquote expandable>' : '<blockquote>'
    return `${tag}${title}\n${truncated}</blockquote>`
  }

  /** 构建飞书思考过程元素（折叠/普通，样式参考 openclaw-lark/builder.ts:486-523） */
  private buildThinkingFeishu(state: ChatMessageState): Record<string, unknown> | null {
    const cfg = this.getThinkingCfg('feishu')
    if (!cfg.enabled || !state.thinkingStartTime) return null
    const blockEnded = !!state.thinkingEndTime || state.hasSentFinal
    const hasPlain = !!state.thinkingContent
    if (!hasPlain && !blockEnded) return null

    const t = this.getThinkingTitle(state)

    // 加密兜底分支
    if (!hasPlain) {
      if (cfg.encryptedFallback === 'hide') return null
      if (cfg.encryptedFallback === 'badge') {
        // 仅一行灰色标题，不渲染折叠面板
        return { tag: 'markdown', content: `<font color='grey'>💭 ${t.zh}</font>` }
      }
      // 'placeholder'：走原占位逻辑
    }

    const rawContent = state.thinkingContent || '_（模型未返回思考过程明文，已加密保护）_'
    const truncated = rawContent.length > cfg.maxLength
      ? rawContent.slice(0, cfg.maxLength) + '...'
      : rawContent
    if (cfg.collapsible) {
      return {
        tag: 'collapsible_panel',
        // 思考进行中默认展开（让用户实时看到进度），结束后折叠节省空间
        expanded: !blockEnded,
        header: {
          title: {
            tag: 'markdown',
            content: `💭 ${t.en}`,
            i18n_content: {
              zh_cn: `💭 ${t.zh}`,
              en_us: `💭 ${t.en}`,
            },
          },
          vertical_align: 'center',
          icon: {
            tag: 'standard_icon',
            token: 'down-small-ccm_outlined',
            size: '16px 16px',
          },
          icon_position: 'follow_text',
          icon_expanded_angle: -180,
        },
        border: { color: 'grey', corner_radius: '5px' },
        vertical_spacing: '8px',
        padding: '8px 8px 8px 8px',
        elements: [
          { tag: 'markdown', content: truncated, text_size: 'notation' },
        ],
      }
    }
    return { tag: 'markdown', content: `💭 **${t.zh}**\n${truncated}` }
  }

  /**
   * 思考过程标题：进行中显示"思考中… X.Xs"，结束后显示"思考了 X.Xs / Thought for X.Xs"。
   * 返回双语对象以匹配飞书卡片 i18n_content（样式参考 openclaw-lark/builder.ts:160-183）。
   */
  private getThinkingTitle(state: ChatMessageState): { zh: string; en: string } {
    if (!state.thinkingStartTime) return { zh: '思考过程', en: 'Thinking' }
    // 思考已结束（出现了 text/tool_use 或对话已完成）：显示冻结时间
    const endTime = state.thinkingEndTime || (state.hasSentFinal ? new Date() : null)
    if (endTime) {
      const ms = endTime.getTime() - state.thinkingStartTime.getTime()
      if (ms < 50) return { zh: '思考过程', en: 'Thinking' }
      const d = formatElapsed(ms)
      return { zh: `思考了 ${d}`, en: `Thought for ${d}` }
    }
    // 思考进行中：实时显示
    const ms = Date.now() - state.thinkingStartTime.getTime()
    if (ms < 500) return { zh: '思考中…', en: 'Thinking…' }
    const d = formatElapsed(ms)
    return { zh: `思考中… ${d}`, en: `Thinking… ${d}` }
  }

  /** 构建统一消息的 HTML 内容（Telegram） */
  private buildUnifiedHtml(state: ChatMessageState): string {
    const TG_LIMIT = 4000 // Telegram 4096 预留安全边距

    // 检查是否有实质内容
    const hasContent = state.thinkingContent ||
                       state.thinkingStartTime ||
                       state.textContent ||
                       state.visibleTools.length > 0

    const footerText = this.buildFooterPlain(state, { isFinal: false })
    const footerBlock = footerText ? `\n\n<i>${this.escapeHtml(footerText)}</i>` : ''

    if (!hasContent) {
      return `思考中…${footerBlock}`
    }

    // 先构建工具区域和文本区域（这些是固定优先级较高的内容）
    let toolBlock = ''
    const hasTools = state.visibleTools.length > 0
    const hasText = state.textContent

    if (hasTools) {
      const toolLines = state.visibleTools.map(tool => {
        const emoji = tool.status === 'pending' ? '🔵' : '🟢'
        let displayText = ''
        if (tool.description) {
          displayText = ` - ${this.escapeHtml(tool.description)}`
        } else if (tool.input) {
          const truncatedInput = tool.input.length > 50 ? tool.input.slice(0, 50) + '...' : tool.input
          displayText = ` - ${this.escapeHtml(truncatedInput)}`
        }
        return `${emoji} ${this.escapeHtml(tool.name)}${displayText}`
      }).join('\n')
      toolBlock = `\n\n${toolLines}`
    }

    let textBlock = ''
    if (hasText) {
      const converted = this.markdownToHtml(state.textContent)
      if (hasTools) {
        textBlock = `\n\n${'—'.repeat(16)}\n\n` + converted
      } else {
        textBlock = '\n\n' + converted
      }
    } else {
      // text 未出现，显示占位
      textBlock = '\n\n⏳ 处理中...'
    }

    // 计算 thinking 区域可用空间
    const otherLen = toolBlock.length + textBlock.length
    // blockquote 标签开销: <blockquote expandable>💭 思考过程\n...</blockquote> ≈ 60
    const thinkingOverhead = 60
    const thinkingBudget = TG_LIMIT - otherLen - thinkingOverhead - footerBlock.length

    const thinkingBlock = this.buildThinkingHtml(state, thinkingBudget)

    let result = (thinkingBlock + toolBlock + textBlock + footerBlock).trim()

    // 如果仍然超长（文本区域本身就很长），从文本区域末尾截断
    if (result.length > TG_LIMIT) {
      const available = TG_LIMIT - thinkingBlock.length - toolBlock.length - footerBlock.length - 20
      if (available > 100 && hasText) {
        const converted = this.markdownToHtml(state.textContent)
        const truncatedText = this.truncateHtml(converted, available)
        textBlock = hasTools
          ? `\n\n${'—'.repeat(16)}\n\n` + truncatedText
          : '\n\n' + truncatedText
        result = (thinkingBlock + toolBlock + textBlock + footerBlock).trim()
      }
    }

    return result || '...'
  }

  /** 构建统一消息的飞书卡片 JSON */
  private buildUnifiedCard(state: ChatMessageState): string {
    const elements: Record<string, unknown>[] = []

    // 检查是否有实质内容
    const hasContent = state.thinkingContent ||
                       state.thinkingStartTime ||
                       state.textContent ||
                       state.visibleTools.length > 0

    const footerText = this.buildFooterPlain(state, { isFinal: false })
    const footerElement = footerText
      ? { tag: 'markdown', content: `<font color='grey'>${footerText}</font>` }
      : null

    // 如果没有实质内容，显示占位消息（纯文本）
    if (!hasContent) {
      elements.push({ tag: 'markdown', content: '思考中…' })
      if (footerElement) elements.push(footerElement)
      return JSON.stringify({
        schema: '2.0',
        config: { wide_screen_mode: true },
        body: { elements },
      })
    }

    // 区域1: thinking（折叠/展开，由配置决定）
    const thinkingElement = this.buildThinkingFeishu(state)
    if (thinkingElement) elements.push(thinkingElement)

    // 区域2: 工具调用列表（最多3条）
    const hasTools = state.visibleTools.length > 0
    const hasText = state.textContent

    if (hasTools) {
      const toolLines = state.visibleTools.map(tool => {
        const emoji = tool.status === 'pending' ? '🔵' : '🟢'
        // 优先显示 description，如果没有则显示截断的 input
        let displayText = ''
        if (tool.description) {
          displayText = ` - ${tool.description}`
        } else if (tool.input) {
          const truncatedInput = tool.input.length > 50 ? tool.input.slice(0, 50) + '...' : tool.input
          displayText = ` - ${truncatedInput}`
        }
        return `${emoji} **${tool.name}**${displayText}`
      }).join('\n')  // 每行之间换行
      elements.push({ tag: 'markdown', content: toolLines })
    }

    // 区域3: 文本内容
    if (hasText) {
      // 如果有工具区域，在工具后添加分割线
      if (hasTools) {
        elements.push({ tag: 'markdown', content: `${'—'.repeat(20)}\n\n${state.textContent}` })
      } else {
        elements.push({ tag: 'markdown', content: state.textContent })
      }
    } else {
      // text 未出现，显示占位
      elements.push({ tag: 'markdown', content: '⏳ 处理中...' })
    }

    // 底部 footer
    if (footerElement) elements.push(footerElement)

    return JSON.stringify({
      schema: '2.0',
      config: { wide_screen_mode: true },
      body: { elements },
    })
  }

  /** 核心方法：编辑或发送统一消息 */
  private editOrSend(
    platform: Platform,
    chatId: string,
    forceSend: boolean = false
  ): Promise<void> {
    const state = this.getChatState(chatId)
    // 如果平台不支持 editMessage，使用旧的分散发送模式
    if (!platform.editMessage && !state.messageId) {
      // 不支持 editMessage 且还没有消息ID，走旧的分散发送逻辑
      return this.fallbackSend(platform, chatId)
    }

    // 使用 Promise 链串行化编辑操作
    state.editPromiseChain = state.editPromiseChain.then(async () => {
      // 在链内部开头增加保护：done 后不再编辑
      if (state.hasSentFinal) return
      try {
        // 流式输出关闭：仅首次发送占位（forceSend=true）和 done 事件可通过；中间增量编辑全部跳过
        if (!this.uiConfig.streaming.enabled && !forceSend && state.messageId) {
          return
        }
        // 节流逻辑（forceSend 为 true 时跳过）
        const now = Date.now()
        const timeSinceLastEdit = now - state.lastEditTime

        if (!forceSend && timeSinceLastEdit < this.editThrottleInterval) {
          // 设置节流定时器
          if (!state.editThrottleTimer) {
            state.hasPendingEdit = true
            state.editThrottleTimer = setTimeout(() => {
              state.editThrottleTimer = undefined
              if (state.hasPendingEdit) {
                state.hasPendingEdit = false
                this.editOrSend(platform, chatId).catch(err => {
                  logger.debug('Throttled edit failed', { error: String(err) })
                })
              }
            }, this.editThrottleInterval - timeSinceLastEdit)
          }
          return
        }

        state.lastEditTime = Date.now()
        state.hasPendingEdit = false

        // 构建消息内容
        const content = platform.name === 'telegram'
          ? this.buildUnifiedHtml(state)
          : this.buildUnifiedCard(state)

        // 检查内容是否与上次发送的相同，避免不必要的编辑
        if (content === state.lastSentContent) {
          logger.debug('Content unchanged, skipping edit')
          return
        }

        if (!state.messageId) {
          // 首次发送
          const options = platform.name === 'telegram'
            ? { parseMode: 'HTML' as const }
            : undefined
          logger.debug('Sending first unified message', { forceSend, contentLen: content.length })
          const messageId = await platform.send(chatId, content, options)
          state.messageId = messageId
          state.lastSentContent = content
          logger.debug('Unified message sent', { messageId })
        } else {
          // 编辑现有消息
          if (platform.editMessage) {
            const options = platform.name === 'telegram'
              ? { parseMode: 'HTML' as const }
              : undefined
            logger.debug('Editing unified message', { messageId: state.messageId, forceSend })
            await platform.editMessage(chatId, state.messageId, content, options)
            state.lastSentContent = content
            logger.debug('Unified message edited', { messageId: state.messageId })
          }
        }
      } catch (error) {
        const errStr = String(error)
        // 忽略 "not modified" 错误（内容未变化）
        if (!errStr.includes('not modified') && !errStr.includes('Bad Request: message is not modified')) {
          logger.error('Failed to edit/send unified message', { error: errStr })
        }
      }
    })
    return state.editPromiseChain
  }

  /** 降级发送方法（不支持 editMessage 的平台） */
  private async fallbackSend(platform: Platform, chatId: string): Promise<void> {
    // 飞书等平台使用流式发送控制器
    if (platform.name === 'feishu' && platform.sendStreaming) {
      // 流式发送由 processChat 中的 streamingController 处理
      // 这里仅作为保底
      return
    }

    // 不支持流式的平台（如微信 ilink）：流式期间完全不发，
    // 等 done 时由 sendFinalSummaryMessage 一次性发完整 markdown 消息。
    if (platform.supportsStreaming === false) {
      return
    }

    // 其他平台：发送普通文本
    const fbState = this.chatStates.get(chatId)
    if (fbState?.textContent) {
      await platform.send(chatId, fbState.textContent, { parseMode: 'Markdown' })
    }
  }

  /** 构建最终消息的 HTML 内容（done 时使用，不含工具行） */
  private buildFinalHtml(state: ChatMessageState, costUSD?: number, inputTokens?: number, outputTokens?: number): string {
    const TG_LIMIT = 4000

    // footer 主行（状态 · 耗时 · 模型 · 目录）+ 第二行（token / 成本）
    const footerText = this.buildFooterPlain(state, { isFinal: true })
    const costText = this.buildCostLinePlain(costUSD, inputTokens, outputTokens)
    let footerBlock = ''
    if (footerText || costText) {
      const lines: string[] = []
      if (footerText) lines.push(this.escapeHtml(footerText))
      if (costText) lines.push(this.escapeHtml(costText))
      footerBlock = `\n\n<i>${lines.join('\n')}</i>`
    }

    // 文本区域
    let textBlock = ''
    if (state.textContent) {
      textBlock = '\n\n' + this.markdownToHtml(state.textContent)
    }

    // thinking 区域预算
    const thinkingOverhead = 60
    const fixedLen = footerBlock.length + thinkingOverhead
    const thinkingBudget = TG_LIMIT - fixedLen - textBlock.length

    const thinkingBlock = this.buildThinkingHtml(state, thinkingBudget)

    let result = (thinkingBlock + textBlock + footerBlock).trim()

    // 如果仍然超长，从文本区域截断（保留 thinking 折叠块和 footer 完整）
    if (result.length > TG_LIMIT) {
      const available = TG_LIMIT - thinkingBlock.length - footerBlock.length - 10
      if (available > 100 && state.textContent) {
        const converted = this.markdownToHtml(state.textContent)
        textBlock = '\n\n' + this.truncateHtml(converted, available)
        result = (thinkingBlock + textBlock + footerBlock).trim()
      }
    }

    return result || '已完成'
  }

  /** 构建最终消息的飞书卡片 JSON */
  private buildFinalCard(state: ChatMessageState, costUSD?: number, inputTokens?: number, outputTokens?: number): string {
    const elements: Record<string, unknown>[] = []

    // 区域1: thinking 区域（折叠/展开）
    const thinkingElement = this.buildThinkingFeishu(state)
    if (thinkingElement) elements.push(thinkingElement)

    // 区域2: 文本内容
    if (state.textContent) {
      elements.push({ tag: 'markdown', content: state.textContent })
    }

    // 区域3: 底部 footer 主行 + 第二行 cost（每行单独换行）
    const footerText = this.buildFooterPlain(state, { isFinal: true })
    const costText = this.buildCostLinePlain(costUSD, inputTokens, outputTokens)
    if (footerText || costText) {
      const lines: string[] = []
      if (footerText) lines.push(footerText)
      if (costText) lines.push(costText)
      elements.push({ tag: 'markdown', content: `<font color='grey'>${lines.join('\n')}</font>` })
    }

    if (elements.length === 0) {
      elements.push({ tag: 'markdown', content: '已完成' })
    }

    return JSON.stringify({
      schema: '2.0',
      config: { wide_screen_mode: true },
      body: { elements },
    })
  }

  /** 构建 footer 的 Markdown 渲染（全平台 plain 文本一致，斜体包装弱化为次要信息） */
  private buildFooterMarkdown(
    state: ChatMessageState,
    costUSD?: number,
    inputTokens?: number,
    outputTokens?: number,
  ): string {
    const footerText = this.buildFooterPlain(state, { isFinal: true })
    const costText = this.buildCostLinePlain(costUSD, inputTokens, outputTokens)
    if (!footerText && !costText) return ''
    const lines: string[] = []
    if (footerText) lines.push(`*${footerText}*`)
    if (costText) lines.push(`*${costText}*`)
    // 与正文之间用分隔线区隔
    return `\n\n---\n${lines.join('\n')}`
  }

  /** 构建最终消息的纯 Markdown 内容（用于不支持 HTML / 飞书卡片的平台，例如微信 ilink）
   *  注意：微信只渲染最终回复 + footer，不显示 thinking 块。 */
  private buildFinalMarkdown(
    state: ChatMessageState,
    costUSD?: number,
    inputTokens?: number,
    outputTokens?: number,
  ): string {
    const text = state.textContent || ''
    const result = text + this.buildFooterMarkdown(state, costUSD, inputTokens, outputTokens)
    return result.trim() || '已完成'
  }
  private buildToolSummaryContent(
    state: ChatMessageState,
    options?: { wrapInCodeBlock?: boolean }
  ): string {
    const tools = state.completedTools
    if (tools.length === 0) return ''
    const wrapInCodeBlock = options?.wrapInCodeBlock === true
    const cfg = this.uiConfig.toolSummary
    const maxInputLen = cfg.maxInputLength
    const maxOutputLen = cfg.maxOutputLength
    const maxTools = cfg.maxTools
    const toolsToRender = tools.slice(0, maxTools)

    const truncateWithHint = (text: string, maxLen: number): string => {
      if (text.length <= maxLen) return text
      const omitted = text.length - maxLen
      return `${text.slice(0, maxLen)}\n... [已截断，省略 ${omitted} 字符]`
    }

    // 防止内容里本身包含 ``` 破坏代码块闭合
    const sanitizeForCodeFence = (text: string): string => text.replace(/```/g, '``\u200b`')

    const sections: string[] = []

    for (const tool of toolsToRender) {
      const lines: string[] = []
      
      // 时间格式 [HH:MM:SS]
      const timestamp = tool.timestamp || new Date()
      const timeStr = timestamp.toLocaleTimeString('zh-CN', { hour12: false })
      
      // 标题行: [HH:MM:SS] toolName - description（不加✅）
      const desc = tool.description ? ` - ${tool.description}` : ''
      lines.push(`[${timeStr}] ${tool.name}${desc}`)

      // 输入
      if (tool.input) {
        const truncatedInput = truncateWithHint(tool.input, maxInputLen)
        if (wrapInCodeBlock) {
          lines.push('Input:')
          lines.push('```text')
          lines.push(sanitizeForCodeFence(truncatedInput))
          lines.push('```')
        } else {
          lines.push(`📥 Input:`)
          lines.push('```')
          lines.push(truncatedInput)
          lines.push('```')
        }
      }

      // 结果（按平台截断）
      if (tool.result) {
        lines.push(wrapInCodeBlock ? 'Output:' : '📤 Output:')
        const truncatedResult = truncateWithHint(tool.result, maxOutputLen)
        if (wrapInCodeBlock) {
          lines.push('```text')
          lines.push(sanitizeForCodeFence(truncatedResult))
          lines.push('```')
        } else {
          lines.push(truncatedResult)
        }
      }

      sections.push(lines.join('\n'))
    }

    if (tools.length > toolsToRender.length) {
      sections.push(`... [工具过多，已省略 ${tools.length - toolsToRender.length} 个工具项]`)
    }

    const content = sections.join('\n---------------------------------------------------------------\n')
    return content
  }

  /** 发送最终汇总消息（编辑统一消息为最终版本，发送工具汇总） */
  private async sendFinalSummaryMessage(platform: Platform, chatId: string, event: AgentEvent): Promise<void> {
    const state = this.getChatState(chatId)

    // 快捷操作按钮（仅 Telegram）
    const replyKeyboard = platform.name === 'telegram'
      ? REPLY_QUICK_ACTIONS.map(row => row.map(btn => ({ text: btn.label, callbackData: btn.data })))
      : undefined

    // 1. 编辑统一消息为最终版本（去掉工具行）
    if (state.messageId && platform.editMessage) {
      const finalContent = platform.name === 'telegram'
        ? this.buildFinalHtml(state, event.costUSD, event.inputTokens, event.outputTokens)
        : this.buildFinalCard(state, event.costUSD, event.inputTokens, event.outputTokens)

      const options = platform.name === 'telegram'
        ? { parseMode: 'HTML' as const, inlineKeyboard: replyKeyboard }
        : undefined

      try {
        await platform.editMessage(chatId, state.messageId, finalContent, options)
        logger.debug('Unified message finalized', { messageId: state.messageId })
      } catch (error) {
        const errStr = String(error)
        if (!errStr.includes('not modified')) {
          logger.error('Failed to finalize unified message', { error: errStr })
        }
      }
    } else if (!state.messageId) {
      // 如果统一消息还没发送（例如只有 text 或不支持流式编辑的平台），发送最终消息
      let finalContent: string
      let options: { parseMode: 'HTML' | 'Markdown'; inlineKeyboard?: typeof replyKeyboard } | undefined

      if (platform.name === 'telegram') {
        finalContent = this.buildFinalHtml(state, event.costUSD, event.inputTokens, event.outputTokens)
        options = { parseMode: 'HTML', inlineKeyboard: replyKeyboard }
      } else if (platform.supportsStreaming === false) {
        // 不支持流式编辑的纯 markdown 平台（如微信 ilink）
        finalContent = this.buildFinalMarkdown(state, event.costUSD, event.inputTokens, event.outputTokens)
        options = { parseMode: 'Markdown' }
      } else {
        // 飞书卡片
        finalContent = this.buildFinalCard(state, event.costUSD, event.inputTokens, event.outputTokens)
        options = undefined
      }

      await platform.send(chatId, finalContent, options)
    }

    // 2. 如果有已完成的工具且配置启用，发送工具汇总折叠卡片
    if (this.uiConfig.toolSummary.enabled && state.completedTools.length > 0) {
      const title = `使用工具汇总 (${state.completedTools.length}个)`
      const toolSummary = this.buildToolSummaryContent(state, {
        wrapInCodeBlock: platform.name === 'feishu',
      })
      const useCollapsible = this.uiConfig.toolSummary.collapsible
      logger.debug('Sending tool summary', {
        platform: platform.name,
        toolCount: state.completedTools.length,
        contentLength: toolSummary.length,
        collapsible: useCollapsible,
        hasCollapsible: !!platform.sendCollapsible,
      })
      try {
        let summaryMsgId = ''
        if (useCollapsible && platform.sendCollapsible) {
          summaryMsgId = await platform.sendCollapsible(chatId, title, toolSummary, { parseMode: 'text' })
        } else {
          summaryMsgId = await platform.send(chatId, `**${title}**\n\n${toolSummary}`, { parseMode: 'Markdown' })
        }
        if (!summaryMsgId) {
          logger.warn('Tool summary not delivered (empty messageId returned)', {
            platform: platform.name,
            toolCount: state.completedTools.length,
            contentLength: toolSummary.length,
          })
        }
      } catch (error) {
        logger.error('Failed to send tool summary', {
          platform: platform.name,
          error: String(error),
          contentLength: toolSummary.length,
        })
      }
    } else if (!this.uiConfig.toolSummary.enabled) {
      logger.debug('Tool summary disabled by config', { toolCount: state.completedTools.length })
    }

    // 3. 不在此处 resetChatState，保留 hasSentFinal=true 防止延迟事件触发重复发送
    // 状态会在下次 processChat 开始时重置
  }

  /** 格式化成本信息（无 emoji） */
  private formatCostInfo(costUSD?: number, inputTokens?: number, outputTokens?: number): string {
    const parts: string[] = []
    if (costUSD !== undefined && costUSD > 0) {
      parts.push(`$${costUSD.toFixed(4)}`)
    }
    if (inputTokens !== undefined || outputTokens !== undefined) {
      const input = inputTokens ?? 0
      const output = outputTokens ?? 0
      const total = input + output
      parts.push(`${total.toLocaleString()} tokens`)
    }
    return parts.join(' · ')
  }

  /** 格式化时间戳为可读格式 */
  private formatTime(time: Date): string {
    return time.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  }

  /** HTML 转义 */
  private escapeHtml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  }
  
  /** Markdown → HTML 转换（用于 Telegram HTML 模式） */
  private markdownToHtml(text: string): string {
    // 用占位符保护代码块和行内代码，防止内容被后续规则二次处理
    const placeholders: string[] = []
    const ph = (html: string) => { placeholders.push(html); return `\x00${placeholders.length - 1}\x00` }

    // 代码块 (```lang\n...\n```)
    let result = text.replace(/```(\w*)\n?([\s\S]*?)```/g, (_, lang, code) => {
      const escaped = this.escapeHtml(code.replace(/\n$/, ''))
      return lang
        ? ph(`<pre><code class="language-${this.escapeHtml(lang)}">${escaped}</code></pre>`)
        : ph(`<pre>${escaped}</pre>`)
    })
    // 行内代码 (`...`)
    result = result.replace(/`([^`]+)`/g, (_, code) => ph(`<code>${this.escapeHtml(code)}</code>`))

    // 转义剩余文本
    result = this.escapeHtml(result)

    // 标题 (# ~ ######) → 加粗（TG HTML 不支持 h1-h6）
    // 必须在加粗规则之前处理，否则 ## 会被误判为粗体边界
    result = result.replace(/^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*$/gm, '<b>$1</b>')

    // 无序列表 (- / * / + 开头) → 圆点
    result = result.replace(/^[ \t]*[-*+][ \t]+/gm, '• ')

    // 水平分割线 (--- / *** / ___)
    result = result.replace(/^[ \t]*([-*_])[ \t]*\1[ \t]*\1[-*_ \t]*$/gm, '─────────')

    // 引用 (> ...) — 转为 <blockquote>。注意此时已 escapeHtml，> 变成了 &gt;
    // 连续的引用行合并为一个 blockquote
    result = result.replace(/(^|\n)((?:&gt;[ \t]?.*(?:\n|$))+)/g, (_m, lead, block) => {
      const inner = block.replace(/^&gt;[ \t]?/gm, '').replace(/\n$/, '')
      return `${lead}<blockquote>${inner}</blockquote>`
    })

    // 粗体 (**...** 或 __...__)
    result = result.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    result = result.replace(/__(.+?)__/g, '<b>$1</b>')
    // 斜体 (*...*)
    result = result.replace(/(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)/g, '<i>$1</i>')
    // 删除线 (~~...~~)
    result = result.replace(/~~(.+?)~~/g, '<s>$1</s>')
    // 链接 [text](url)
    result = result.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>')

    // 恢复占位符
    result = result.replace(/\x00(\d+)\x00/g, (_, idx) => placeholders[Number(idx)])
    return result
  }

  /** 安全截断 HTML 文本，确保标签闭合不被破坏 */
  private truncateHtml(html: string, maxLen: number): string {
    if (html.length <= maxLen) return html

    // 在 maxLen 处截断，然后回退到最近的安全位置（不在标签内部）
    let cutPoint = maxLen - 3 // 留 '...' 的空间
    // 如果截断点在 HTML 标签内部（< 之后但 > 之前），回退到 < 之前
    const lastOpenBracket = html.lastIndexOf('<', cutPoint)
    const lastCloseBracket = html.lastIndexOf('>', cutPoint)
    if (lastOpenBracket > lastCloseBracket) {
      // 截断点在未闭合的标签内，回退
      cutPoint = lastOpenBracket
    }

    let truncated = html.slice(0, cutPoint) + '...'

    // 修复未闭合的标签：收集已打开但未关闭的标签
    const openTags: string[] = []
    const tagRegex = /<\/?([a-zA-Z][a-zA-Z0-9]*)[^>]*>/g
    let match: RegExpExecArray | null
    while ((match = tagRegex.exec(truncated)) !== null) {
      const [fullMatch, tagName] = match
      const tag = tagName.toLowerCase()
      if (fullMatch.startsWith('</')) {
        // 闭合标签：从栈中弹出最近的匹配
        const idx = openTags.lastIndexOf(tag)
        if (idx !== -1) openTags.splice(idx, 1)
      } else if (!fullMatch.endsWith('/>')) {
        // 开启标签（非自闭合）
        openTags.push(tag)
      }
    }

    // 倒序关闭未闭合的标签
    for (let i = openTags.length - 1; i >= 0; i--) {
      truncated += `</${openTags[i]}>`
    }

    return truncated
  }
  /** 处理 Skill 调用 */
  private async handleSkill(msg: PlatformMessage, skill: Skill, args: string): Promise<void> {
    const platform = this.platforms.get(msg.platform)
    if (!platform) return

    logger.info('Skill invoked', { name: skill.name, args })

    // 构建 skill 提示
    const prompt = buildSkillInvocationPrompt(skill, args ? [args] : [])

    // 创建临时消息对象，将 skill 作为用户消息发送给 Agent
    const skillMsg: PlatformMessage = {
      ...msg,
      content: prompt,
    }

    // 复用普通消息处理流程
    await this.processChat(skillMsg)
  }

  /** 处理普通对话 */
  private async processChat(msg: PlatformMessage): Promise<void> {
    const platform = this.platforms.get(msg.platform)
    if (!platform) return

    const chatKey = `${msg.platform}:${msg.chatId}`

    // 获取项目配置
    const project = this.appConfig.projects.find(p => p.platform === msg.platform)
    if (!project) {
      logger.warn('Project config not found', { platform: msg.platform })
      await platform.send(msg.chatId, '未找到项目配置')
      return
    }

    // 获取 Agent
    const agent = this.getDefaultAgent()
    if (!agent) {
      logger.error('Agent not initialized')
      await platform.send(msg.chatId, 'Agent 未初始化')
      return
    }

    // 获取或创建会话（使用 workDir 生成的项目名称）
    const session = this.sessions.getOrCreate(msg.platform, msg.chatId, this.getCurrentProject())
    logger.debug('Session', {
      chatId: msg.chatId,
      agentSessionId: session.agentSessionId || 'new'
    })

    // 发送"正在输入"提示
    let reactionId: string | undefined
    let typingInterval: NodeJS.Timeout | null = null
    if (platform.indicateTyping) {
      await platform.indicateTyping(msg.chatId)
      // 每5秒持续发送typing状态，直到对话结束
      typingInterval = setInterval(async () => {
        if (this.activeChats.has(chatKey)) {
          try {
            await platform.indicateTyping!(msg.chatId)
          } catch (error) {
            // 忽略typing发送失败
          }
        }
      }, 5000)
    }
    // 同时添加表情反应（如果支持）
    if (platform.react && msg.messageId) {
      const emoji = msg.platform === 'feishu' ? 'OnIt' : '👀'
      reactionId = await platform.react(msg.chatId, msg.messageId, emoji) ?? undefined
    }

    const startTime = Date.now()
    let accumulatedText = '' // 累积文本
    let costUSD: number | undefined // 成本（美元）
    let inputTokens: number | undefined // 输入 token 数
    let outputTokens: number | undefined // 输出 token 数

    // 标记对话开始
    this.activeChats.add(chatKey)
    // 记录最近的对话上下文（用于 outbox 发送）
    this.lastChatContext = { platform: msg.platform, chatId: msg.chatId }
    this.persistLastChatContext()
    // 设置当前活跃的 chatKey（用于生成独立 outbox 目录）
    this.activeChatKey = chatKey

    // 设置环境变量，让 agent 执行的命令可以获取当前对话上下文
    process.env.PTRS_CHAT_ID = msg.chatId
    process.env.PTRS_PLATFORM = msg.platform
    process.env.PTRS_CHAT_KEY = chatKey

    try {
      // 重置上一次对话残留的状态（防止 hasSentFinal 阻止新对话）
      this.resetChatState(msg.chatId)
      // 立即发送"思考中"占位消息
      const chatState = this.getChatState(msg.chatId)
      chatState.startTime = new Date()
      // 注意：thinkingStartTime 不在这里预设，必须等真正的 thinking 事件到达再设置；
      // 否则 buildThinkingHtml 会因为 thinkingStartTime 已存在但 thinkingContent 为空，
      // 错误地渲染 "（模型未返回思考过程明文，已加密保护）" 占位文字。
      chatState.model = this.getEffectiveModel(chatKey)
      chatState.workDir = this.getEffectiveWorkDir(chatKey)
      await this.editOrSend(platform, msg.chatId, true) // forceSend=true 跳过节流
          
      // 调用 Agent（传递附件）
      // 注意：不再使用流式控制器，text 消息通过 handleAgentEvent 单条发送
      const result = await agent.chat(
        msg.content,
        session.agentSessionId,
        async (event) => {
          // 检查是否被用户停止
          if (!this.activeChats.has(chatKey)) {
            // 用户已停止，忽略后续事件
            return
          }

          // Agent 返回的是增量文本，直接累积
          if (event.type === 'text' && event.content) {
            accumulatedText += event.content
          }
          // 捕获成本和 token 信息
          if (event.type === 'done') {
            if (event.costUSD !== undefined) costUSD = event.costUSD
            if (event.inputTokens !== undefined) inputTokens = event.inputTokens
            if (event.outputTokens !== undefined) outputTokens = event.outputTokens
            // 累计 token 使用量
            if (inputTokens !== undefined || outputTokens !== undefined) {
              const prev = this.chatTokenUsage.get(chatKey) || { inputTokens: 0, outputTokens: 0, lastInputTokens: 0 }
              prev.inputTokens += inputTokens || 0
              prev.outputTokens += outputTokens || 0
              prev.lastInputTokens = inputTokens || 0
              this.chatTokenUsage.set(chatKey, prev)
            }
          }
          await this.handleAgentEvent(platform, msg.chatId, event, null, accumulatedText)
        },
        msg.attachments,
        { model: this.getEffectiveModel(chatKey), cwd: this.getEffectiveWorkDir(chatKey) }
      )

      // 检查是否被用户停止
      if (!this.activeChats.has(chatKey)) {
        logger.info('Chat was stopped by user, skipping result', { chatId: msg.chatId })
        return
      }

      // 更新会话
      this.sessions.setAgentSessionId(msg.platform, msg.chatId, result.sessionId)

      // 记录 sessionId 到 chatContext 的映射（用于并发场景下 outbox 路由）
      this.sessionToChatContext.set(result.sessionId, { platform: msg.platform, chatId: msg.chatId })

      // 移除表情反应
      if (platform.unreact && msg.messageId) {
        await platform.unreact(msg.chatId, msg.messageId, reactionId)
      }

      const duration = Date.now() - startTime
      logger.info('Agent response completed', {
        chatId: msg.chatId,
        sessionId: result.sessionId,
        duration: `${duration}ms`,
        costUSD,
        inputTokens,
        outputTokens,
        length: accumulatedText.length,
      })
      // 单独记录 agent 完整回复内容（JSON 序列化保证单行，避免换行破坏日志格式）
      if (accumulatedText) {
        logger.info('Agent final message', {
          chatId: msg.chatId,
          content: JSON.stringify(accumulatedText),
        })
      }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error)
      logger.error('Agent error', { chatId: msg.chatId, error: errMsg })
      // 如果错误已通过 error 事件发送过，就不再重复发送
      try {
        if (!this.getChatState(msg.chatId).hasShownError) {
          await platform.send(msg.chatId, `❌ 错误: ${errMsg}`)
        }
      } catch (sendErr) {
        logger.error('Failed to send error message', { error: String(sendErr) })
      }
      // 出错时也移除表情
      if (platform.unreact && msg.messageId) {
        await platform.unreact(msg.chatId, msg.messageId, reactionId)
      }
    } finally {
      // 清除typing定时器
      if (typingInterval) {
        clearInterval(typingInterval)
      }
      // 标记对话结束
      this.activeChats.delete(chatKey)
    }
  }

  /** 处理命令 */
  private async handleCommand(msg: PlatformMessage, type: string, args?: string): Promise<void> {
    const platform = this.platforms.get(msg.platform)
    if (!platform) return

    // 立即发起表情反应（完全后台执行，不阻塞）— 回调消息不需要反应
    if (!msg.isCallback && platform.react && platform.unreact && msg.messageId) {
      const emoji = msg.platform === 'feishu' ? 'OK' : '👌'
      platform.react(msg.chatId, msg.messageId, emoji)
        .then(reactionId => {
          if (reactionId) {
            setTimeout(() => {
              platform.unreact!(msg.chatId, msg.messageId!, reactionId).catch(() => {})
            }, 500)
          }
        })
        .catch(() => {})
    }

    // 立即处理命令（不等待表情）
    return this.executeCommand(platform, msg, type, args)
  }

  /** 执行命令 */
  private async executeCommand(platform: Platform, msg: PlatformMessage, type: string, args?: string): Promise<void> {
    const chatId = msg.chatId
    const chatKey = `${platform.name}:${chatId}`

    // 飞书等支持卡片的平台，优先用原生卡片渲染
    if (platform.sendCommandCard) {
      const handled = await platform.sendCommandCard(chatId, type, args)
      if (handled) return
    }

    switch (type) {
      case 'new':
        // 创建新会话并可选地开始对话
        this.sessions.clear(platform.name, chatId)
        this.autoApproveChats.delete(`${platform.name}:${chatId}`)
        this.chatTokenUsage.delete(chatKey)
        logger.info('New session created', { chatId })

        // 构建状态信息
        const statusLines = [
          '✅ 新会话已创建',
          '',
          `🤖 Agent: ${this.activeAgentName}`,
          `📁 目录: ${this.getEffectiveWorkDir(chatKey)}`,
          `🔧 模式: ${this.currentMode}`,
          `🧠 模型: ${this.getEffectiveModel(chatKey)}`,
        ]
        const statusMessage = statusLines.join('\n')

        if (args) {
          await platform.send(chatId, statusMessage + '\n\n开始处理...')
          // 创建临时消息对象来触发对话
          const tempMsg: PlatformMessage = {
            platform: platform.name,
            chatId,
            userId: 'command',
            content: args,
          }
          await this.handleMessage(tempMsg)
        } else {
          await platform.send(chatId, statusMessage)
        }
        break

      case 'sessions': {
        // 列出 Agent 历史会话（支持分页）
        const agent2 = this.getDefaultAgent()
        if (!agent2?.listSessions) {
          await platform.send(chatId, '📋 当前 Agent 不支持会话列表')
          break
        }
        const sessionList = await agent2.listSessions()
        if (sessionList.length === 0) {
          await platform.send(chatId, '📋 暂无历史会话')
          break
        }

        const pageSize = 10
        const totalPages = Math.ceil(sessionList.length / pageSize)
        let page = 1
        if (args) {
          const p = parseInt(args, 10)
          if (!isNaN(p) && p > 0) page = Math.min(p, totalPages)
        }
        const start = (page - 1) * pageSize
        const pageItems = sessionList.slice(start, start + pageSize)
        const currentSid = this.sessions.get(platform.name, chatId)?.agentSessionId

        const lines = pageItems.map((s, i) => {
          const idx = start + i + 1
          const active = s.id === currentSid ? ' ✅' : ''
          const time = s.modifiedAt.toLocaleString()
          return `${idx}. ${s.summary}${active}\n   ${time}`
        }).join('\n\n')

        let header = `📋 *Claude Code 历史会话* (${sessionList.length})`
        if (totalPages > 1) header += ` · 第 ${page}/${totalPages} 页`

        // 分页按钮
        const keyboard: { text: string; callbackData: string }[][] = []
        if (totalPages > 1) {
          const navRow: { text: string; callbackData: string }[] = []
          if (page > 1) navRow.push({ text: '⬅ 上一页', callbackData: `/sessions ${page - 1}` })
          if (page < totalPages) navRow.push({ text: '下一页 ➡', callbackData: `/sessions ${page + 1}` })
          if (navRow.length) keyboard.push(navRow)
        }

        const footer = `\n\n💡 使用 \`/switch <序号>\` 切换会话`

        const text = `${header}\n\n${lines}${footer}`
        const sendOptions = {
          parseMode: 'Markdown' as const,
          inlineKeyboard: keyboard.length > 0 ? keyboard : undefined,
        }

        // 回调翻页时编辑原消息，否则发新消息
        if (msg.isCallback && msg.messageId && platform.editMessage) {
          await platform.editMessage(chatId, msg.messageId, text, sendOptions)
        } else {
          await platform.send(chatId, text, sendOptions)
        }
        break
      }

      case 'stop':
        // 停止当前对话（仅标记，实际停止由对话逻辑处理）
        if (this.activeChats.has(chatKey)) {
          this.activeChats.delete(chatKey)
          logger.info('Chat stopped by user', { chatId })
          await platform.send(chatId, '⏹️ 对话已停止')
        } else {
          await platform.send(chatId, 'ℹ️ 当前没有进行中的对话')
        }
        break

      case 'dir':
        await this.handleDirCommand(platform, chatId, chatKey, args)
        break

      case 'switch':
        // 切换到指定历史会话
        if (args) {
          const agent3 = this.getDefaultAgent()
          if (agent3?.listSessions) {
            const sessions = await agent3.listSessions()
            const idx = parseInt(args, 10)
            if (!isNaN(idx) && idx > 0 && idx <= sessions.length) {
              const target = sessions[idx - 1]
              this.sessions.setAgentSessionId(platform.name, chatId, target.id)
              await platform.send(chatId, `✅ 已切换到会话: ${target.summary}\nID: ${target.id.slice(0, 8)}...`)
            } else {
              await platform.send(chatId, `❌ 无效的会话编号，请使用 /sessions 查看列表`)
            }
          }
        } else {
          await platform.send(chatId, '用法: /switch <编号>')
        }
        break

      case 'skills':
        // 列出可用技能/工具
        await platform.send(chatId, await this.getSkillsText(), { parseMode: 'Markdown' })
        break

      case 'agent': {
        const available = Array.from(this.agents.keys())
        if (args && available.includes(args)) {
          const oldAgent = this.activeAgentName
          this.activeAgentName = args
          // 切换 agent 时清除当前会话（agent 的 session 不互通）
          this.sessions.clear(platform.name, chatId)
          // 切换默认模型到新 agent 的内置模型
          const newModels = this.getBuiltinModels()
          if (newModels.length > 0) {
            const chatKey = `${platform.name}:${chatId}`
            this.chatModels.set(chatKey, newModels[0].key)
            this.currentModel = newModels[0].key
          }
          // 刷新 skill 目录
          this.skills.setDirs(this.getSkillDirs())
          logger.info('Agent switched', { from: oldAgent, to: args })
          await platform.send(chatId, `✅ Agent 已切换: ${oldAgent} → *${args}*\n会话已重置，模型: ${this.currentModel}`, { parseMode: 'Markdown' })
        } else if (args) {
          await platform.send(chatId, `❌ 未知 Agent: ${args}\n可用: ${available.join(', ')}`)
        } else {
          // 显示当前状态和按钮
          let text = `🤖 *当前 Agent*: ${this.activeAgentName}\n\n*可用 Agent:*`
          const keyboard: { text: string; callbackData: string }[][] = []
          const row: { text: string; callbackData: string }[] = []
          for (const name of available) {
            const label = name === this.activeAgentName ? `✓ ${name}` : name
            row.push({ text: label, callbackData: `/agent ${name}` })
          }
          keyboard.push(row)
          await platform.send(chatId, text, { parseMode: 'Markdown', inlineKeyboard: keyboard })
        }
        break
      }

      case 'chatlog': {
        // 查看运行日志
        const validLevels = ['debug', 'info', 'warn', 'error'] as const
        type LLevel = typeof validLevels[number]
        const minLevel: LLevel = args && validLevels.includes(args.toLowerCase() as LLevel)
          ? args.toLowerCase() as LLevel
          : 'info'

        const entries = logger.getRecentLogs(minLevel, 50)
        if (entries.length === 0) {
          await platform.send(chatId, `ℹ️ 暂无 ${minLevel}+ 级别的日志`)
          break
        }

        const header = `📋 *运行日志* (${minLevel}+, 最近 ${entries.length} 条)\n`
        const body = entries.map(e => e.line).join('\n')

        const logText = header + '```\n' + body + '\n```'
        const maxLen = 4000
        const finalText = logText.length > maxLen
          ? header + '```\n' + body.slice(-(maxLen - header.length - 10)) + '\n```'
          : logText

        await platform.send(chatId, finalText, { parseMode: 'Markdown' })
        break
      }

      case 'clear':
        this.sessions.clear(platform.name, chatId)
        this.autoApproveChats.delete(`${platform.name}:${chatId}`)
        this.chatTokenUsage.delete(chatKey)
        logger.info('Session cleared', { chatId })
        await platform.send(chatId, '✅ 会话已清除')
        break

      case 'mode':
        // Codex 原生模式也可以直接设置
        if (args && ['default', 'acceptEdits', 'bypassPermissions', 'plan',
          'suggest', 'auto-edit', 'full-auto', 'yolo'].includes(args)) {
          // 将 codex 原生模式映射到 PermissionMode 存储
          const modeMap: Record<string, PermissionMode> = {
            'suggest': 'default', 'auto-edit': 'acceptEdits',
            'full-auto': 'bypassPermissions', 'yolo': 'bypassPermissions',
          }
          this.currentMode = (modeMap[args] || args) as PermissionMode
          // 同步到 Agent（agent 内部会做适配）
          for (const [, agent] of this.agents) {
            if (agent.setPermissionMode) agent.setPermissionMode(args as PermissionMode)
          }
          logger.info('Mode changed', { mode: args })
          await platform.send(chatId, `✅ 权限模式已设置为: ${args}`)
        } else {
          const isCodex = this.getDefaultAgent()?.name === 'codex'
          const modes: { key: PermissionMode | string; label: string; desc: string }[] = isCodex
            ? [
                { key: 'suggest', label: '🔒 建议', desc: '每次操作需确认' },
                { key: 'auto-edit', label: '✏️ 自动编辑', desc: '自动允许文件编辑' },
                { key: 'full-auto', label: '⚡ 全自动', desc: '沙箱保护下自动执行' },
                { key: 'yolo', label: '💀 YOLO', desc: '跳过所有审批和沙箱' },
              ]
            : [
                { key: 'default', label: '🔒 默认', desc: '需要确认敏感操作' },
                { key: 'acceptEdits', label: '✏️ 接受编辑', desc: '自动接受文件编辑' },
                { key: 'bypassPermissions', label: '⚡ 绕过权限', desc: '自动执行所有操作' },
                { key: 'plan', label: '📋 计划模式', desc: '先制定计划再执行' },
              ]

          let modeText = `📊 *当前权限模式*\n▶️ ${this.currentMode}\n\n*可用模式:*`

          // 构建 InlineKeyboard，每行2个按钮
          const keyboard: { text: string; callbackData: string }[][] = []
          for (let i = 0; i < modes.length; i += 2) {
            const row: { text: string; callbackData: string }[] = []
            const m1 = modes[i]
            const label1 = m1.key === this.currentMode ? `✓ ${m1.label}` : m1.label
            row.push({ text: label1, callbackData: `/mode ${m1.key}` })

            if (i + 1 < modes.length) {
              const m2 = modes[i + 1]
              const label2 = m2.key === this.currentMode ? `✓ ${m2.label}` : m2.label
              row.push({ text: label2, callbackData: `/mode ${m2.key}` })
            }
            keyboard.push(row)
          }

          await platform.send(chatId, modeText, {
            parseMode: 'Markdown',
            inlineKeyboard: keyboard
          })
        }
        break

      case 'model':
        if (args === '__reset__') {
          // 恢复全局默认
          this.chatModels.delete(chatKey)
          this.persistPerChatSettings()
          logger.info('Model reset to global default', { chatKey, model: this.currentModel })
          await platform.send(chatId, `✅ 已恢复全局默认模型: ${this.currentModel}`)
        } else if (args) {
          // 设置 per-chat 模型
          this.chatModels.set(chatKey, args)
          // 如果是新模型（不在内置列表和已保存列表中），保存为自定义模型
          const builtinKeys = new Set(this.getBuiltinModels().map(m => m.key))
          if (!builtinKeys.has(args) && !this.savedModels.includes(args)) {
            this.savedModels.push(args)
          }
          this.persistPerChatSettings()
          logger.info('Model changed (per-chat)', { chatKey, model: args })
          await platform.send(chatId, `✅ 当前对话模型已设置为: ${args}`)
        } else {
          const currentModel = this.getEffectiveModel(chatKey)
          const allModels = this.getAllModels()

          let modelText = `📊 *当前对话模型*\n▶️ ${currentModel}`
          if (this.chatModels.has(chatKey)) {
            modelText += ` (独立设置)`
          } else {
            modelText += ` (全局默认)`
          }
          modelText += `\n\n*可用模型:*`

          // 构建 InlineKeyboard
          const keyboard: { text: string; callbackData: string }[][] = []
          for (const model of allModels) {
            const label = model.key === currentModel ? `✓ ${model.label}` : model.label
            keyboard.push([{ text: label, callbackData: `/model ${model.key}` }])
          }
          // 如果有独立设置，添加"恢复默认"按钮
          if (this.chatModels.has(chatKey)) {
            keyboard.push([{ text: '↩ 恢复全局默认', callbackData: `/model __reset__` }])
          }

          await platform.send(chatId, modelText, {
            parseMode: 'Markdown',
            inlineKeyboard: keyboard
          })
        }
        break

      case 'status': {
        const session = this.sessions.get(platform.name, chatId)
        const isActive = this.activeChats.has(chatKey)
        const effectiveWorkDir = this.getEffectiveWorkDir(chatKey)
        const projectName = effectiveWorkDir.replace(/\\/g, '/').split('/').filter(Boolean).pop() || effectiveWorkDir

        let statusText = '📊 *当前状态*\n\n'
        statusText += `🤖 Agent: ${this.activeAgentName}\n`
        statusText += `🧠 模型: ${this.getEffectiveModel(chatKey)}${this.chatModels.has(chatKey) ? ' (独立)' : ' (全局)'}\n`
        statusText += `🔒 模式: ${this.currentMode}\n`
        statusText += `📁 目录: ${effectiveWorkDir}${this.chatWorkDirs.has(chatKey) ? ' (独立)' : ' (全局)'}\n`
        statusText += `💬 对话中: ${isActive ? '是' : '否'}\n`

        // 上下文使用量
        const usage = this.chatTokenUsage.get(chatKey)
        if (usage) {
          const lastCtx = usage.lastInputTokens
          const totalIn = usage.inputTokens
          const totalOut = usage.outputTokens
          statusText += `📏 上下文: ${this.formatTokenCount(lastCtx)} (累计 ↑${this.formatTokenCount(totalIn)} ↓${this.formatTokenCount(totalOut)})\n`
        }

        // Git 变更
        const gitInfo = this.getGitStatus(effectiveWorkDir)
        if (gitInfo) {
          statusText += `\n*Git 变更* (${projectName})\n`
          statusText += gitInfo
        }

        // 会话信息
        statusText += `\n*会话信息*\n`
        if (session) {
          statusText += `ID: \`${session.agentSessionId || '无'}\`\n`
          statusText += `项目: ${projectName}\n`
          statusText += `创建: ${session.createdAt.toLocaleString()}\n`
          statusText += `更新: ${session.updatedAt.toLocaleString()}`
        } else {
          statusText += `无活跃会话`
        }
        await platform.send(chatId, statusText, { parseMode: 'Markdown' })
        break
      }

      case 'help':
        // 飞书平台使用帮助卡片
        if (platform.name === 'feishu' && 'sendHelpCard' in platform) {
          await (platform as { sendHelpCard: (chatId: string, groupKey?: string) => Promise<void> }).sendHelpCard(chatId, args)
        }
        // Telegram 平台使用交互式帮助菜单
        else if (platform.name === 'telegram' && 'sendHelpMenu' in platform) {
          await (platform as { sendHelpMenu: (chatId: string, groupKey?: string, messageId?: string) => Promise<void> }).sendHelpMenu(chatId, args)
        }
        // 其他平台使用纯文本帮助
        else {
          await platform.send(chatId, getHelpText(), { parseMode: 'Markdown' })
        }
        break

      case 'menu':
        if (platform.setMenu) {
          const action = args?.trim() === 'remove' ? 'remove' : 'set'
          await platform.setMenu(chatId, action)
        } else {
          await platform.send(chatId, '当前平台不支持此功能')
        }
        break

      case 'loop': {
        // /loop 是 Claude Code 内置 skill（循环执行命令）。
        // PTRS 不处理循环逻辑，只把原文转给 agent，让 Claude Code SDK 的 skill 系统接管。
        const passContent = args ? `/loop ${args}` : '/loop'
        const passThroughMsg: PlatformMessage = { ...msg, content: passContent }
        await this.processChat(passThroughMsg)
        break
      }

      case 'reload': {
        // 热加载配置（不重启进程）：UI / 模型 / 模式 / 日志 / MCP
        await platform.send(chatId, '⚙️ 正在重新加载配置…')
        try {
          const newConfig = await loadConfig()
          const before = {
            model: this.currentModel,
            mode: this.currentMode,
            logLevel: this.appConfig.logLevel,
            streamingMs: this.uiConfig.streaming.intervalMs,
          }

          // 1) UI 配置（流式 / footer / thinking / 工具汇总）
          this.uiConfig = Engine.resolveUiConfig(newConfig.ui)

          // 2) Agent 模型 / 权限模式同步到所有 agent
          if (newConfig.agent.model && newConfig.agent.model !== this.currentModel) {
            this.currentModel = newConfig.agent.model
            for (const [, agent] of this.agents) {
              if (agent.setModel) agent.setModel(this.currentModel)
            }
          }
          const newMode = newConfig.agent.permissions?.defaultMode
          if (newMode && newMode !== this.currentMode) {
            this.currentMode = newMode
            for (const [, agent] of this.agents) {
              if (agent.setPermissionMode) agent.setPermissionMode(this.currentMode)
            }
          }

          // 3) 日志级别
          if (newConfig.logLevel) logger.setLevel(newConfig.logLevel)

          // 4) MCP 服务器（如有变更，重新加载）
          if (newConfig.agent.mcpServers) {
            for (const [, agent] of this.agents) {
              if (agent.setMcpServers) agent.setMcpServers(newConfig.agent.mcpServers)
            }
          }

          // 5) 替换 appConfig
          this.appConfig = newConfig
          // 平台级 thinking 覆盖依赖 appConfig.platforms，须在替换之后重建
          this.rebuildPlatformThinking()

          const lines = [
            '✅ 配置已重新加载',
            `• 模型: ${before.model} → ${this.currentModel}`,
            `• 模式: ${before.mode} → ${this.currentMode}`,
            `• 日志: ${before.logLevel || 'info'} → ${newConfig.logLevel || 'info'}`,
            `• 流式间隔: ${before.streamingMs}ms → ${this.uiConfig.streaming.intervalMs}ms`,
          ]
          await platform.send(chatId, lines.join('\n'))
          logger.info('Config reloaded via /reload', {
            chatId, platform: platform.name,
            model: this.currentModel, mode: this.currentMode,
          })
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : String(error)
          await platform.send(chatId, `❌ 重新加载失败: ${errMsg}`)
          logger.error('Config reload failed', { error: errMsg })
        }
        break
      }

      case 'restart': {
        // 重新编译 + 重启进程：npm run build 后 spawn 新进程，老进程退出
        await platform.send(chatId, '🔧 正在重新编译并重启进程，请稍候…')
        try {
          // 项目根目录：从 dist/core/engine.js 上跳两级
          const projectRoot = resolve(fileURLToPath(import.meta.url), '..', '..', '..')
          const isWin = process.platform === 'win32'
          const shellCmd = 'npm run build && npm start'
          const child = spawn(
            isWin ? 'cmd' : 'sh',
            isWin ? ['/c', shellCmd] : ['-c', shellCmd],
            {
              cwd: projectRoot,
              detached: true,
              stdio: 'ignore',
              windowsHide: true,
            }
          )
          child.unref()
          logger.info('Restart triggered: rebuild + relaunch', {
            chatId, platform: platform.name, projectRoot, childPid: child.pid,
          })
          await platform.send(chatId, `✅ 已派发重新构建与启动（PID=${child.pid}），当前进程将在 1 秒后退出。`)
          setTimeout(() => {
            this.shutdown()
            process.exit(0)
          }, 1000)
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : String(error)
          await platform.send(chatId, `❌ 重启失败: ${errMsg}`)
          logger.error('Restart failed', { error: errMsg })
        }
        break
      }

      case 'mcp':
        await this.handleMcpCommand(platform, chatId, args)
        break

      case 'whoami': {
        let text = `用户 ID: \`${msg.userId}\`\n平台: ${msg.platform}`
        // 追加 Agent 账户信息
        const agent = this.getDefaultAgent()
        text += `\nAgent: ${agent?.name || 'unknown'}`
        // Codex 账户信息
        const codexAuth = (this.appConfig as AppConfig & { _codexAuth?: { accountId?: string; email?: string } })._codexAuth
        if (agent?.name === 'codex' && codexAuth) {
          if (codexAuth.email) text += `\nCodex 账户: ${codexAuth.email}`
          if (codexAuth.accountId) text += `\n账户 ID: \`${codexAuth.accountId}\``
        }
        await platform.send(chatId, text, { parseMode: 'Markdown' })
        break
      }
    }
  }

  /** 执行卡片内命令（不发送响应） */
  private async executeCardAction(platformName: string, chatId: string, type: string, args?: string): Promise<void> {
    const chatKey = `${platformName}:${chatId}`

    switch (type) {
      case 'new':
        this.sessions.clear(platformName, chatId)
        logger.info('Card action: New session created', { chatId })
        break

      case 'clear':
        this.sessions.clear(platformName, chatId)
        logger.info('Card action: Session cleared', { chatId })
        break

      case 'stop':
        if (this.activeChats.has(chatKey)) {
          this.activeChats.delete(chatKey)
          logger.info('Card action: Chat stopped', { chatId })
        }
        break

      case 'mode':
        if (args && ['default', 'acceptEdits', 'bypassPermissions', 'plan'].includes(args)) {
          this.currentMode = args as PermissionMode
          for (const [, agent] of this.agents) {
            if (agent.setPermissionMode) agent.setPermissionMode(args as PermissionMode)
          }
          logger.info('Card action: Mode changed', { mode: args })
        }
        break

      case 'model':
        if (args) {
          const cardChatKey = `${platformName}:${chatId}`
          if (args === '__reset__') {
            this.chatModels.delete(cardChatKey)
          } else {
            this.chatModels.set(cardChatKey, args)
            const builtinKeys = new Set(this.getBuiltinModels().map(m => m.key))
            if (!builtinKeys.has(args) && !this.savedModels.includes(args)) {
              this.savedModels.push(args)
            }
          }
          this.persistPerChatSettings()
          logger.info('Card action: Model changed', { chatKey: cardChatKey, model: args })
        }
        break

      case 'dir':
        // 处理目录切换命令（per-chat）
        if (args) {
          const dirChatKey = `${platformName}:${chatId}`
          const parts = args.split(' ')
          const subCmd = parts[0]
          const subArgs = parts.slice(1).join(' ')

          if (subCmd === '__reset__') {
            this.chatWorkDirs.delete(dirChatKey)
            this.persistPerChatSettings()
            logger.info('Card action: WorkDir reset', { chatKey: dirChatKey })
          } else if (subCmd === 'select' && subArgs) {
            // act:/dir select N - 选择历史记录中的第 N 个目录
            const index = parseInt(subArgs, 10)
            if (!isNaN(index) && index > 0) {
              const project = this.getCurrentProject()
              const dir = this.dirHistory.get(project, index)
              if (dir && existsSync(dir)) {
                this.chatWorkDirs.set(dirChatKey, dir)
                this.dirHistory.add(project, dir)
                this.persistPerChatSettings()
                logger.info('Card action: Directory changed (per-chat)', { chatKey: dirChatKey, dir })
              }
            }
          }
        }
        break

      case 'switch':
        // 切换到指定会话
        if (args) {
          const agent3 = this.getDefaultAgent()
          if (agent3?.listSessions) {
            const sessions = await agent3.listSessions()
            const idx = parseInt(args, 10)
            if (!isNaN(idx) && idx > 0 && idx <= sessions.length) {
              const target = sessions[idx - 1]
              this.sessions.setAgentSessionId(platformName, chatId, target.id)
              logger.info('Card action: Session switched', { sessionId: target.id })
            }
          }
        }
        break
    }
  }

  /** 处理 /mcp 命令 */
  private async handleMcpCommand(platform: Platform, chatId: string, args?: string): Promise<void> {
    const parts = args?.trim().split(/\s+/) || []
    const action = parts[0]?.toLowerCase()
    const serverName = parts.slice(1).join(' ')

    if (action === 'on') {
      if (serverName) {
        // 启用单个: /mcp on <name>
        if (!(serverName in this.allMcpServers)) {
          await platform.send(chatId, `❌ 未找到 MCP 服务器: \`${serverName}\``, { parseMode: 'Markdown' })
          return
        }
        this.disabledMcpServers.delete(serverName)
        this.persistDisabledMcpServers()
        this.syncMcpToAgents()
        await platform.send(chatId, `✅ 已启用 MCP 服务器: \`${serverName}\``, { parseMode: 'Markdown' })
      } else {
        // 启用所有: /mcp on
        this.disabledMcpServers.clear()
        this.persistDisabledMcpServers()
        this.syncMcpToAgents()
        const count = Object.keys(this.allMcpServers).length
        await platform.send(chatId, `✅ 已启用全部 ${count} 个 MCP 服务器`)
      }
      this.registerPlatformCommands().catch(() => {})
    } else if (action === 'off') {
      if (serverName) {
        // 禁用单个: /mcp off <name>
        if (!(serverName in this.allMcpServers)) {
          await platform.send(chatId, `❌ 未找到 MCP 服务器: \`${serverName}\``, { parseMode: 'Markdown' })
          return
        }
        this.disabledMcpServers.add(serverName)
        this.persistDisabledMcpServers()
        this.syncMcpToAgents()
        await platform.send(chatId, `✅ 已禁用 MCP 服务器: \`${serverName}\``, { parseMode: 'Markdown' })
      } else {
        // 禁用所有: /mcp off
        for (const name of Object.keys(this.allMcpServers)) {
          this.disabledMcpServers.add(name)
        }
        this.persistDisabledMcpServers()
        this.syncMcpToAgents()
        await platform.send(chatId, '✅ 已禁用所有 MCP 服务器')
      }
      this.registerPlatformCommands().catch(() => {})
    } else if (action === 'reload') {
      // 重新加载配置: /mcp reload
      this.allMcpServers = this.loadMcpServersFromSettings()
      // 清理已不存在的 disabled 条目
      for (const name of [...this.disabledMcpServers]) {
        if (!(name in this.allMcpServers)) this.disabledMcpServers.delete(name)
      }
      this.persistDisabledMcpServers()
      this.syncMcpToAgents()
      const total = Object.keys(this.allMcpServers).length
      await platform.send(chatId, `✅ 已重新加载，共 ${total} 个 MCP 服务器`)
      this.registerPlatformCommands().catch(() => {})
    } else {
      // 列出 MCP 服务器
      const total = Object.keys(this.allMcpServers).length
      const activeCount = total - this.disabledMcpServers.size

      let text = `🔌 *MCP 服务器* (${activeCount}/${total})\n`

      if (total === 0) {
        text += `\n未找到任何 MCP 服务器配置`
        text += `\n\n💡 请在 Claude Code 设置文件中配置 \`mcpServers\``
      } else {
        text += `\n`
        for (const [name, config] of Object.entries(this.allMcpServers)) {
          const isEnabled = !this.disabledMcpServers.has(name)
          const status = isEnabled ? '🟢' : '⚪'
          let detail = ''
          if ('command' in config) {
            detail = `stdio: ${config.command}`
          } else if ('url' in config) {
            detail = `${config.type}: ${config.url}`
          }
          text += `${status} \`${name}\`${detail ? ` — ${detail}` : ''}\n`
        }
      }

      // InlineKeyboard: 每个服务器一行切换按钮 + 底部全局操作
      const keyboard: { text: string; callbackData: string }[][] = []
      for (const name of Object.keys(this.allMcpServers)) {
        const isEnabled = !this.disabledMcpServers.has(name)
        keyboard.push([{
          text: isEnabled ? `🔴 禁用 ${name}` : `🟢 启用 ${name}`,
          callbackData: isEnabled ? `/mcp off ${name}` : `/mcp on ${name}`,
        }])
      }
      if (total > 1) {
        keyboard.push([
          { text: '🟢 启用所有', callbackData: '/mcp on' },
          { text: '🔴 禁用所有', callbackData: '/mcp off' },
        ])
      }
      if (total > 0) {
        keyboard.push([{ text: '🔄 重新加载', callbackData: '/mcp reload' }])
      }

      await platform.send(chatId, text, {
        parseMode: 'Markdown',
        inlineKeyboard: keyboard.length > 0 ? keyboard : undefined,
      })
    }
  }

  /** 初始化 MCP 服务器（默认全部启用） */
  private initMcpServers(): void {
    this.allMcpServers = this.loadMcpServersFromSettings()
    // 从持久化恢复 disabled 列表
    this.loadDisabledMcpServers()
    // 同步到 agent
    this.syncMcpToAgents()
    const total = Object.keys(this.allMcpServers).length
    const active = total - this.disabledMcpServers.size
    if (total > 0) {
      logger.info('MCP servers initialized', { total, active, disabled: [...this.disabledMcpServers] })
    }
  }

  /** 获取当前启用的 MCP 服务器 */
  private getActiveMcpServers(): Record<string, McpServerConfig> {
    const active: Record<string, McpServerConfig> = {}
    for (const [name, config] of Object.entries(this.allMcpServers)) {
      if (!this.disabledMcpServers.has(name)) {
        active[name] = config
      }
    }
    return active
  }

  /** 同步当前启用的 MCP 服务器到所有 Agent */
  private syncMcpToAgents(): void {
    const active = this.getActiveMcpServers()
    for (const [, agent] of this.agents) {
      if (agent.setMcpServers) agent.setMcpServers(active)
    }
  }

  /** 加载持久化的 disabled MCP 列表 */
  private loadDisabledMcpServers(): void {
    const file = join(this.ptrsDir, 'mcp-disabled.json')
    if (!existsSync(file)) return
    try {
      const data = JSON.parse(readFileSync(file, 'utf-8'))
      if (Array.isArray(data)) {
        // 只保留仍然存在的服务器名
        for (const name of data) {
          if (typeof name === 'string' && name in this.allMcpServers) {
            this.disabledMcpServers.add(name)
          }
        }
      }
    } catch { /* ignore */ }
  }

  /** 持久化 disabled MCP 列表 */
  private persistDisabledMcpServers(): void {
    try {
      writeFileSync(
        join(this.ptrsDir, 'mcp-disabled.json'),
        JSON.stringify([...this.disabledMcpServers]),
      )
    } catch (e) {
      logger.error('Failed to persist disabled MCP list', { error: String(e) })
    }
  }

  /** 从设置文件加载 MCP 服务器配置（兼容 Claude Code 和 Codex） */
  private loadMcpServersFromSettings(): Record<string, McpServerConfig> {
    const servers: Record<string, McpServerConfig> = {}
    const home = homedir()

    // JSON 格式设置文件（Claude Code）
    const jsonPaths = [
      { path: join(home, '.claude.json'), key: 'mcpServers' },
      { path: join(home, '.claude', 'settings.json'), key: 'mcpServers' },
      { path: join(home, '.claude', 'settings.local.json'), key: 'mcpServers' },
      { path: join(this.currentWorkDir, '.claude', 'settings.json'), key: 'mcpServers' },
      { path: join(this.currentWorkDir, '.claude', 'settings.local.json'), key: 'mcpServers' },
    ]

    for (const { path: settingsPath, key } of jsonPaths) {
      if (!existsSync(settingsPath)) continue
      try {
        const content = readFileSync(settingsPath, 'utf-8')
        const settings = JSON.parse(content) as Record<string, unknown>
        const mcpServers = settings[key] as Record<string, McpServerConfig> | undefined
        if (mcpServers && typeof mcpServers === 'object') {
          for (const [name, config] of Object.entries(mcpServers)) {
            if (!config || typeof config !== 'object' || Object.keys(config).length === 0) continue
            servers[name] = config
          }
          logger.debug('Loaded MCP servers from settings', {
            path: settingsPath,
            count: Object.keys(mcpServers).length,
          })
        }
      } catch (error) {
        logger.error('Failed to load MCP settings', { path: settingsPath, error: String(error) })
      }
    }

    // TOML 格式 Codex 配置中的 MCP 服务器
    const codexHome = process.env.CODEX_HOME || join(home, '.codex')
    const codexConfigPath = join(codexHome, 'config.toml')
    if (existsSync(codexConfigPath)) {
      try {
        const content = readFileSync(codexConfigPath, 'utf-8')
        // 简单解析 [mcp_servers.xxx] 段落
        const mcpEntries = this.parseCodexMcpServers(content)
        for (const [name, config] of Object.entries(mcpEntries)) {
          servers[name] = config
        }
        if (Object.keys(mcpEntries).length > 0) {
          logger.debug('Loaded MCP servers from Codex config', {
            path: codexConfigPath,
            count: Object.keys(mcpEntries).length,
          })
        }
      } catch (error) {
        logger.error('Failed to load Codex MCP config', { path: codexConfigPath, error: String(error) })
      }
    }

    return servers
  }

  /** 从 Codex config.toml 解析 MCP 服务器配置 */
  private parseCodexMcpServers(toml: string): Record<string, McpServerConfig> {
    const servers: Record<string, McpServerConfig> = {}
    // 匹配 [mcp_servers.name] 段落
    const sectionRegex = /^\[mcp_servers\.(\w+)\]\s*$/gm
    let match: RegExpExecArray | null

    const sections: Array<{ name: string; start: number }> = []
    while ((match = sectionRegex.exec(toml)) !== null) {
      sections.push({ name: match[1], start: match.index + match[0].length })
    }

    for (let i = 0; i < sections.length; i++) {
      const section = sections[i]
      const end = i + 1 < sections.length ? sections[i + 1].start : toml.length
      const block = toml.substring(section.start, end)

      // 提取 command 和 args
      const commandMatch = block.match(/^command\s*=\s*"([^"]+)"/m)
      const argsMatch = block.match(/^args\s*=\s*\[([^\]]*)\]/m)

      if (commandMatch) {
        const args = argsMatch
          ? argsMatch[1].split(',').map(a => a.trim().replace(/^"|"$/g, '')).filter(Boolean)
          : []
        servers[section.name] = { command: commandMatch[1], args }
      }
    }
    return servers
  }

  /** 获取可用技能列表 */
  private async getSkillsText(): Promise<string> {
    const skills = await this.skills.listAll()

    // 按来源目录分组 - 使用与 getSkillDirs 相同的逻辑获取目录路径
    const skillDirs = this.getSkillDirs()
    const projectDir = skillDirs[0] || ''
    const globalDir = skillDirs[1] || ''

    // 使用路径比较过滤（统一小写比较，兼容 Windows）
    const normalizePath = (p: string) => p.toLowerCase().replace(/\\/g, '/')
    const projectSkills = projectDir ? skills.filter(s => normalizePath(s.source).startsWith(normalizePath(projectDir))) : []
    const globalSkills = globalDir ? skills.filter(s => normalizePath(s.source).startsWith(normalizePath(globalDir))) : []

    let text = `🔧 *可用 Skills*\n`

    if (skills.length === 0) {
      text += `\n❌ 未发现任何 Skill\n` +
        `💡 请在 Agent 配置的 skills 目录下创建 SKILL.md 文件添加自定义 skills`
    } else {
      text += `\n⚡ *共 ${skills.length} 个 Skills*`

      if (projectSkills.length > 0) {
        text += `\n\n📁 *项目级* \`${this.shortenPath(projectDir)}\`:\n`
        for (const s of projectSkills) {
          text += `  • \`/${s.name}\` — ${s.description}\n`
        }
      }

      if (globalSkills.length > 0) {
        text += `\n🌐 *全局* \`${this.shortenPath(globalDir)}\`:\n`
        for (const s of globalSkills) {
          text += `  • \`/${s.name}\` — ${s.description}\n`
        }
      }

      // 未分类的 skills（来自其他目录）
      const otherSkills = skills.filter(s =>
        !normalizePath(s.source).startsWith(normalizePath(projectDir)) &&
        !normalizePath(s.source).startsWith(normalizePath(globalDir))
      )
      if (otherSkills.length > 0) {
        text += `\n📂 *其他*:\n`
        for (const s of otherSkills) {
          text += `  • \`/${s.name}\` — ${s.description} (${this.shortenPath(s.source)})\n`
        }
      }

      text += `\n💡 使用 \`/<skill-name>\` 调用 skill`
    }

    return text
  }

  /** 缩短路径显示 */
  private shortenPath(path: string): string {
    const home = homedir()
    if (path.startsWith(home)) {
      return '~' + path.slice(home.length)
    }
    // 显示最后两级目录
    const parts = path.replace(/\\/g, '/').split('/')
    if (parts.length > 2) {
      return '...' + parts.slice(-2).join('/')
    }
    return path
  }

  /** 格式化 token 数为可读格式（如 128k, 1.2M） */
  private formatTokenCount(tokens: number): string {
    if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
    if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(0)}k`
    return String(tokens)
  }

  /** 获取指定目录的 git 状态摘要 */
  private getGitStatus(workDir: string): string | null {
    try {
      const gitStatus = execSync('git status --short', {
        cwd: workDir,
        encoding: 'utf-8',
        timeout: 5000,
        stdio: ['pipe', 'pipe', 'pipe'],
      }).trim()

      if (!gitStatus) return '`(无变更)`\n'

      const lines = gitStatus.split('\n').filter(Boolean)

      // 统计
      const modified = lines.filter(l => l.match(/^.?M/)).length
      const added = lines.filter(l => l.startsWith('A ') || l.startsWith('??')).length
      const deleted = lines.filter(l => l.match(/^.?D/)).length
      const parts: string[] = []
      if (modified > 0) parts.push(`${modified} 修改`)
      if (added > 0) parts.push(`${added} 新增`)
      if (deleted > 0) parts.push(`${deleted} 删除`)
      let summary = parts.join(', ') + '\n'

      // 列表显示
      const display = lines.slice(0, 15)
      summary += '```\n' + display.join('\n')
      if (lines.length > 15) summary += `\n... 还有 ${lines.length - 15} 个文件`
      summary += '\n```\n'

      return summary
    } catch {
      return null
    }
  }

  /** 获取当前配置 */
  getConfig() {
    return {
      model: this.currentModel,
      mode: this.currentMode,
      workDir: this.currentWorkDir,
    }
  }

  /** 将 skills 和 MCP 工具注册到各平台的命令菜单 */
  async registerPlatformCommands(): Promise<void> {
    const cmds: Array<{ command: string; description: string }> = []

    // 收集 skills
    const skills = await this.skills.listAll()
    for (const s of skills) {
      cmds.push({ command: s.name, description: s.description })
    }

    // 收集 MCP 服务器（每个 MCP 作为 mcp_<name> 命令展示在列表中，但不可直接调用）
    for (const [name] of Object.entries(this.allMcpServers)) {
      const enabled = !this.disabledMcpServers.has(name)
      cmds.push({
        command: `mcp_${name}`,
        description: `[MCP${enabled ? '' : ' OFF'}] ${name}`,
      })
    }

    // 注册到所有支持的平台
    for (const [, platform] of this.platforms) {
      if (platform.registerDynamicCommands) {
        await platform.registerDynamicCommands(cmds)
      }
    }
  }

  /** 处理 /dir 命令（per-chat 工作目录） */
  private async handleDirCommand(platform: Platform, chatId: string, chatKey: string, args?: string): Promise<void> {
    const project = this.getCurrentProject()
    const currentDir = this.getEffectiveWorkDir(chatKey)
    const isCustom = this.chatWorkDirs.has(chatKey)

    // 无参数 - 显示当前目录和历史
    if (!args) {
      const history = this.dirHistory.list(project)

      let dirText = `📁 *当前工作目录*\n\`${currentDir}\``
      if (isCustom) {
        dirText += ` (独立设置)`
      } else {
        dirText += ` (全局默认)`
      }
      const keyboard: { text: string; callbackData: string }[][] = []

      if (history.length > 0) {
        dirText += `\n\n*历史记录:*`
        history.forEach((dir, i) => {
          const isCurrent = dir === currentDir
          if (isCurrent) {
            dirText += `\n▶️ \`${dir}\``
          } else {
            dirText += `\n\`${dir}\``
            keyboard.push([{ text: `选择 ${dir.split(/[\\/]/).pop() || dir}`, callbackData: `/dir ${i + 1}` }])
          }
        })
      }

      // 如果有独立设置，添加"恢复默认"按钮
      if (isCustom) {
        keyboard.push([{ text: '↩ 恢复全局默认', callbackData: `/dir __reset__` }])
      }

      await platform.send(chatId, dirText, {
        parseMode: 'Markdown',
        inlineKeyboard: keyboard.length > 0 ? keyboard : undefined
      })
      return
    }

    // 恢复全局默��
    if (args.trim() === '__reset__') {
      this.chatWorkDirs.delete(chatKey)
      this.persistPerChatSettings()
      logger.info('WorkDir reset to global default', { chatKey, workDir: this.currentWorkDir })
      await platform.send(chatId, `✅ 已恢复全局默认目录: ${this.currentWorkDir}`)
      return
    }

    const arg = args.trim()

    // 尝试解析为序号
    const index = parseInt(args, 10)
    if (!isNaN(index) && index > 0) {
      const dir = this.dirHistory.get(project, index)
      if (!dir) {
        await platform.send(chatId, `❌ 无效的历史序号: ${index}`)
        return
      }
      args = dir
    }

    // 解析路径（支持相对路径，基于当前 chat 的有效目录）
    let newDir = args
    if (!isAbsolute(newDir)) {
      newDir = resolve(currentDir, newDir)
    }

    // 验证目录是否存在
    if (!existsSync(newDir)) {
      await platform.send(chatId, `❌ 目录不存在: ${newDir}`)
      return
    }

    // 设置 per-chat 工作目录
    this.chatWorkDirs.set(chatKey, newDir)
    this.dirHistory.add(project, newDir)
    this.persistPerChatSettings()

    // 清理会话（参考 cc-connect）
    this.sessions.clear(platform.name, chatId)

    logger.info('Working directory changed (per-chat)', { chatKey, workDir: newDir })
    await platform.send(chatId, `✅ 当前对话工作目录已切换为: ${newDir}`)
  }

  /** 启动 outbox 目录监控 */
  private startOutboxWatcher(): void {
    // 先处理启动前已存在的文件
    this.processOutboxFiles()

    try {
      // 使用 recursive: true 递归监控子目录（Windows/macOS 支持，Linux 需要轮询）
      this.outboxWatcher = watch(this.outboxDir, { recursive: true }, (_event, filename) => {
        if (filename && filename.endsWith('.json')) {
          // 延迟处理，确保文件写入完成
          setTimeout(() => this.processOutboxFiles(), 100)
        }
      })
      logger.debug('Outbox watcher started', { dir: this.outboxDir, recursive: true })
    } catch (error) {
      logger.error('Failed to start outbox watcher', { error: String(error) })
    }
  }

  /** 安全解析 outbox JSON，处理 Windows 路径中的单反斜杠问题 */
  private parseOutboxJson(content: string): { image?: string; file?: string; caption?: string; targetChat?: { platform: string; chatId: string }; sessionId?: string } | null {
    // 第一步：修复 bash echo 导致的转义序列问题
    // bash 会把 \t 解释为制表符，\n 解释为换行符，需要恢复为 \t、\n 形式
    const normalizedContent = content
      .replace(/\t/g, '\\t')  // 制表符 -> \t
      .replace(/\n/g, '\\n')  // 换行符 -> \n
      .replace(/\r/g, '\\r')  // 回车符 -> \r

    // 第二步：尝试标准 JSON 解析
    try {
      return JSON.parse(normalizedContent) as { image?: string; file?: string; caption?: string; targetChat?: { platform: string; chatId: string }; sessionId?: string }
    } catch {
      // 解析失败，继续尝试修复 Windows 路径中的单反斜杠
    }

    // 第三步：修复 Windows 路径中的单反斜杠（只在 image/file 字段值中）
    try {
      const fixed = normalizedContent
        // 先处理 image 字段
        .replace(
          /"image"\s*:\s*"([A-Za-z]:[\\/][^"]*?)"/g,
          (match, path) => {
            // 将路径中的单反斜杠转义为双反斜杠（JSON格式）
            // 只转义后面不是JSON转义字符的反斜杠
            const fixedPath = path.replace(/\\(?![\\"/bfnrt])/g, '\\\\')
            return `"image":"${fixedPath}"`
          }
        )
        // 再处理 file 字段
        .replace(
          /"file"\s*:\s*"([A-Za-z]:[\\/][^"]*?)"/g,
          (match, path) => {
            const fixedPath = path.replace(/\\(?![\\"/bfnrt])/g, '\\\\')
            return `"file":"${fixedPath}"`
          }
        )

      return JSON.parse(fixed) as { image?: string; file?: string; caption?: string; targetChat?: { platform: string; chatId: string }; sessionId?: string }
    } catch (e) {
      logger.error('Failed to parse outbox JSON even after fix attempt', {
        content: content.substring(0, 100),
        error: String(e)
      })
      return null
    }
  }

  /** 处理 outbox 目录中的文件 */
  private processOutboxFiles(): void {
    try {
      // 先处理基础目录下的 json 文件（向后兼容，使用 lastChatContext）
      const files = readdirSync(this.outboxDir).filter(f => f.endsWith('.json')).sort()
      for (const file of files) {
        // 跳过正在处理的文件
        if (this.outboxProcessing.has(file)) continue
        this.outboxProcessing.add(file)

        const filePath = join(this.outboxDir, file)
        try {
          const content = readFileSync(filePath, 'utf-8')
          const data = this.parseOutboxJson(content)
          if (!data) {
            logger.error('Failed to parse outbox JSON', { file })
            try { unlinkSync(filePath) } catch { /* ignore */ }
            this.outboxProcessing.delete(file)
            continue
          }

          this.handleOutboxItem(data).then(() => {
            try { unlinkSync(filePath) } catch { /* ignore */ }
          }).catch(error => {
            logger.error('Failed to process outbox item', { file, error: String(error) })
            try { unlinkSync(filePath) } catch { /* ignore */ }
          }).finally(() => {
            this.outboxProcessing.delete(file)
          })
        } catch (error) {
          logger.error('Failed to read outbox file', { file, error: String(error) })
          try { unlinkSync(filePath) } catch { /* ignore */ }
          this.outboxProcessing.delete(file)
        }
      }

      // 再处理子目录下的 json 文件（chatKey 从目录名推断）
      const subdirs = readdirSync(this.outboxDir, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => d.name)

      for (const subdir of subdirs) {
        // 从目录名恢复 chatKey（将 _ 替换回 :）
        // 注意：这是一个简化处理，可能有冲突，但用于路由足够了
        const chatKey = this.parseChatKeyFromDirName(subdir)
        const subPath = join(this.outboxDir, subdir)
        const subFiles = readdirSync(subPath).filter(f => f.endsWith('.json')).sort()

        for (const file of subFiles) {
          const fileKey = `${subdir}/${file}`
          if (this.outboxProcessing.has(fileKey)) continue
          this.outboxProcessing.add(fileKey)

          const filePath = join(subPath, file)
          try {
            const content = readFileSync(filePath, 'utf-8')
            const data = this.parseOutboxJson(content)
            if (!data) {
              logger.error('Failed to parse outbox JSON', { file: fileKey })
              try { unlinkSync(filePath) } catch { /* ignore */ }
              this.outboxProcessing.delete(fileKey)
              continue
            }

            // 使用目录名推断的 chatKey
            this.handleOutboxItem(data, chatKey).then(() => {
              try { unlinkSync(filePath) } catch { /* ignore */ }
            }).catch(error => {
              logger.error('Failed to process outbox item', { file: fileKey, error: String(error) })
              try { unlinkSync(filePath) } catch { /* ignore */ }
            }).finally(() => {
              this.outboxProcessing.delete(fileKey)
            })
          } catch (error) {
            logger.error('Failed to read outbox file', { file: fileKey, error: String(error) })
            try { unlinkSync(filePath) } catch { /* ignore */ }
            this.outboxProcessing.delete(fileKey)
          }
        }
      }
    } catch (error) {
      logger.error('Failed to read outbox directory', { error: String(error) })
    }
  }

  /** 从目录名解析 chatKey */
  private parseChatKeyFromDirName(dirName: string): string | undefined {
    // 目录名格式: platform_chatId
    // 需要恢复为 platform:chatId
    // 找到第一个下划线，分割 platform 和 chatId
    const idx = dirName.indexOf('_')
    if (idx === -1) return undefined
    const platform = dirName.substring(0, idx)
    const chatId = dirName.substring(idx + 1)
    return `${platform}:${chatId}`
  }

  /** 处理单个 outbox 项目 */
  private async handleOutboxItem(data: { image?: string; file?: string; caption?: string; targetChat?: { platform: string; chatId: string }; sessionId?: string }, chatKeyFromDir?: string): Promise<void> {
    // 优先级: targetChat > chatKeyFromDir > sessionId映射 > lastChatContext
    let targetContext = data.targetChat
    if (!targetContext && chatKeyFromDir) {
      // 从 chatKey 解析 platform 和 chatId
      const idx = chatKeyFromDir.indexOf(':')
      if (idx !== -1) {
        targetContext = { platform: chatKeyFromDir.substring(0, idx), chatId: chatKeyFromDir.substring(idx + 1) }
      }
    }
    if (!targetContext && data.sessionId) {
      targetContext = this.sessionToChatContext.get(data.sessionId)
    }
    if (!targetContext) {
      targetContext = this.lastChatContext
    }
    if (!targetContext) {
      logger.warn('No chat context for outbox item, skipping')
      return
    }

    const { platform: platformName, chatId } = targetContext
    const platform = this.platforms.get(platformName)
    if (!platform) {
      logger.warn('Platform not found for outbox item', { platform: platformName })
      return
    }

    if (data.image) {
      if (!existsSync(data.image)) {
        logger.warn('Outbox image file not found', { path: data.image })
        return
      }
      const buffer = readFileSync(data.image)
      if (platform.sendImage) {
        const filename = data.image.split(/[\\/]/).pop() || 'image.png'
        await platform.sendImage(chatId, buffer, data.caption, filename)
        logger.info('Outbox image sent', { path: data.image, chatId })
      } else {
        await platform.send(chatId, `[图片: ${data.image}]${data.caption ? '\n' + data.caption : ''}`)
      }
    } else if (data.file) {
      if (!existsSync(data.file)) {
        logger.warn('Outbox file not found', { path: data.file })
        return
      }
      const buffer = readFileSync(data.file)
      const filename = data.file.split(/[\\/]/).pop() || 'file'
      if (platform.sendFile) {
        await platform.sendFile(chatId, buffer, filename, data.caption)
        logger.info('Outbox file sent', { path: data.file, chatId })
      } else {
        await platform.send(chatId, `[文件: ${filename}]${data.caption ? '\n' + data.caption : ''}`)
      }
    }
  }

  /** 获取 outbox 基础目录路径（供外部使用） */
  getOutboxDir(): string {
    return this.outboxDir
  }

  /** 获取特定对话的 outbox 目录路径
   * @param chatKey 格式为 "platform:chatId"，如 "telegram:-100xxx"
   * @returns 对话专属的 outbox 目录路径
   */
  getChatOutboxDir(chatKey?: string): string {
    const key = chatKey || this.activeChatKey
    if (!key) {
      // 没有活跃对话时返回基础目录（向后兼容）
      return this.outboxDir
    }
    // 将 chatKey 转换为安全的目录名（替换特殊字符）
    const safeKey = key.replace(/[:]/g, '_').replace(/[^a-zA-Z0-9_-]/g, '_')
    const chatOutboxDir = join(this.outboxDir, safeKey)
    // 确保目录存在
    if (!existsSync(chatOutboxDir)) {
      mkdirSync(chatOutboxDir, { recursive: true })
    }
    return chatOutboxDir
  }

  /** 持久化 lastChatContext 到磁盘 */
  private persistLastChatContext(): void {
    if (!this.lastChatContext) return
    try {
      writeFileSync(join(this.ptrsDir, 'last-chat.json'), JSON.stringify(this.lastChatContext))
    } catch (e) {
      logger.error('Failed to persist lastChatContext', { error: String(e) })
    }
  }

  /** 从磁盘恢复 lastChatContext */
  private restoreLastChatContext(): void {
    const file = join(this.ptrsDir, 'last-chat.json')
    if (!existsSync(file)) return
    try {
      this.lastChatContext = JSON.parse(readFileSync(file, 'utf-8'))
      logger.info('Restored lastChatContext', this.lastChatContext)
    } catch {
      // ignore
    }
  }

  /** 启动内嵌 API Server */

  /** 加载持久化的 per-chat 设置（模型 + 工作目录） */
  private loadPerChatSettings(): void {
    const file = join(this.ptrsDir, 'models.json')
    if (!existsSync(file)) return
    try {
      const data = JSON.parse(readFileSync(file, 'utf-8'))
      if (Array.isArray(data.models)) {
        this.savedModels = data.models
      }
      // 恢复 per-chat 模型设置
      if (data.chatModels && typeof data.chatModels === 'object') {
        for (const [k, v] of Object.entries(data.chatModels)) {
          if (typeof v === 'string') this.chatModels.set(k, v)
        }
      }
      // 恢复 per-chat 工作目录设置
      if (data.chatWorkDirs && typeof data.chatWorkDirs === 'object') {
        for (const [k, v] of Object.entries(data.chatWorkDirs)) {
          if (typeof v === 'string' && existsSync(v)) this.chatWorkDirs.set(k, v)
        }
      }
      logger.info('Loaded per-chat settings', {
        models: this.savedModels.length,
        chatModels: this.chatModels.size,
        chatWorkDirs: this.chatWorkDirs.size,
      })
    } catch {
      // ignore
    }
  }

  /** 持久化 per-chat 设置 */
  private persistPerChatSettings(): void {
    try {
      const data = {
        models: this.savedModels,
        chatModels: Object.fromEntries(this.chatModels),
        chatWorkDirs: Object.fromEntries(this.chatWorkDirs),
      }
      writeFileSync(join(this.ptrsDir, 'models.json'), JSON.stringify(data, null, 2))
    } catch (e) {
      logger.error('Failed to persist per-chat settings', { error: String(e) })
    }
  }

  /** 获取指定 chat 的有效模型（per-chat > 全局默认） */
  private getEffectiveModel(chatKey: string): string {
    return this.chatModels.get(chatKey) || this.currentModel
  }

  /** 获取指定 chat 的有效工作目录（per-chat > 全局默认） */
  private getEffectiveWorkDir(chatKey: string): string {
    return this.chatWorkDirs.get(chatKey) || this.currentWorkDir
  }

  /** 获取全部可选模型列表（内置 + 自定义，去重） */
  private getAllModels(): Array<{ key: string; label: string }> {
    const builtinKeys = new Set(this.getBuiltinModels().map(m => m.key))
    const models = [...this.getBuiltinModels()]
    for (const m of this.savedModels) {
      if (!builtinKeys.has(m)) {
        // 自定义模型：从 key 生成简短 label（兼容 claude- 和其他前缀）
        const label = m.replace(/^claude-/, '').replace(/^gpt-/, 'GPT-').replace(/-\d{8}$/, '')
        models.push({ key: m, label })
      }
    }
    return models
  }

  /** 启动内嵌 API Server */
  private startApiServer(): void {
    this.apiServer = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/send') {
        this.handleSendRequest(req, res)
      } else {
        res.writeHead(404)
        res.end('Not Found')
      }
    })

    this.apiServer.listen(0, '127.0.0.1', () => {
      const addr = this.apiServer!.address()
      if (addr && typeof addr === 'object') {
        const port = addr.port
        const portFile = join(this.ptrsDir, 'api.port')
        writeFileSync(portFile, String(port))
        logger.info('API server started', { port })
      }
    })
  }

  /** 处理 POST /send 请求 */
  private handleSendRequest(req: IncomingMessage, res: ServerResponse): void {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', async () => {
      try {
        const body: SendRequest = JSON.parse(Buffer.concat(chunks).toString())

        // 优先使用 targetChat，否则 fallback 到 lastChatContext
        const targetContext = body.targetChat || this.lastChatContext
        if (!targetContext) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'no active chat' }))
          return
        }

        const { platform: platformName, chatId } = targetContext
        const platform = this.platforms.get(platformName)
        if (!platform) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: `platform ${platformName} not found` }))
          return
        }

        // caption 归属优先级：images[0] > files[0] > 单独文本
        let captionConsumed = false

        // 发送图片（如有 message 则作为第一张图片的 caption）
        if (body.images?.length) {
          for (let i = 0; i < body.images.length; i++) {
            const img = body.images[i]
            const buffer = Buffer.from(img.data, 'base64')
            const caption = i === 0 ? body.message : undefined
            if (i === 0 && body.message) captionConsumed = true
            if (platform.sendImage) {
              await platform.sendImage(chatId, buffer, caption, img.fileName)
            } else {
              const text = caption ? `[图片: ${img.fileName}] ${caption}` : `[图片: ${img.fileName}]`
              await platform.send(chatId, text)
            }
          }
        }

        // 发送文件（无图片时把 message 作为第一个文件的 caption）
        if (body.files?.length) {
          for (let i = 0; i < body.files.length; i++) {
            const f = body.files[i]
            const buffer = Buffer.from(f.data, 'base64')
            const caption = (i === 0 && !captionConsumed) ? body.message : undefined
            if (i === 0 && !captionConsumed && body.message) captionConsumed = true
            if (platform.sendFile) {
              await platform.sendFile(chatId, buffer, f.fileName, caption)
            } else {
              const text = caption ? `[文件: ${f.fileName}] ${caption}` : `[文件: ${f.fileName}]`
              await platform.send(chatId, text)
            }
          }
        }

        // 仅有文本（无图无文件）时单独发送
        if (!captionConsumed && body.message && !body.images?.length && !body.files?.length) {
          await platform.send(chatId, body.message)
        }

        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: String(e) }))
      }
    })
  }

  /** 关闭 API Server 并清理端口文件 */
  shutdown(): void {
    // 清理入站聚合定时器
    for (const buf of this.incomingBuffers.values()) {
      clearTimeout(buf.timer)
    }
    this.incomingBuffers.clear()
    if (this.apiServer) {
      this.apiServer.close()
      const portFile = join(this.ptrsDir, 'api.port')
      try { unlinkSync(portFile) } catch { /* ignore */ }
      logger.info('API server stopped')
    }
    if (this.outboxWatcher) {
      this.outboxWatcher.close()
    }
  }
}
