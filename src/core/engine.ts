// 消息处理引擎

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, unlinkSync, watch, type FSWatcher } from 'fs'
import { isAbsolute, resolve, join } from 'path'
import { homedir } from 'os'
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'http'
import type { Agent, Platform, PlatformMessage, AppConfig, PermissionMode, PermissionResult, StreamingController, DirCardData, StatusCardData, SessionListCardData, SkillsCardData, AgentEvent } from './types.js'
import { SessionManager } from './session.js'
import { parseCommand, getHelpText } from './command.js'
import { logger } from '../utils/logger.js'
import { DirHistory } from './dir-history.js'
import { SkillRegistry, buildSkillInvocationPrompt, type Skill } from './skill.js'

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
  /** 正在处理的 outbox 文件（防止 fs.watch 重复触发） */
  private outboxProcessing = new Set<string>()
  /** outbox 当前关联的 chatId（最近一次对话的 chat） */
  private lastChatContext?: { platform: string; chatId: string }
  /** 内嵌 API Server（供 CLI send 使用） */
  private apiServer?: Server
  private ptrsDir: string
  /** 待处理的权限请求 */
  private pendingPermissions = new Map<string, {
    resolve: (result: PermissionResult) => void
    platform: string
    chatId: string
  }>()
  /** 本次会话自动允许所有权限的 chat（用户点了"允许所有"后记录） */
  private autoApproveChats = new Set<string>()

  constructor(config: EngineConfig) {
    this.sessions = new SessionManager()
    this.agents = config.agents
    this.platforms = config.platforms
    this.appConfig = config.appConfig
    this.currentMode = config.appConfig.agent.permissions?.defaultMode || 'acceptEdits'
    this.currentModel = config.appConfig.agent.model || 'claude-sonnet-4-20250514'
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

  /** 获取默认 Agent（取第一个注册的 Agent） */
  private getDefaultAgent(): Agent | undefined {
    // 优先尝试获取名为 'claude' 的 agent（向后兼容）
    const claudeAgent = this.agents.get('claude')
    if (claudeAgent) return claudeAgent
    // 否则返回第一个 agent
    return this.agents.values().next().value
  }

  /** 获取目录卡片数据（实现 CardDataProvider 接口） */
  getDirCardData(_chatId: string): DirCardData {
    const project = this.getCurrentProject()
    const history = this.dirHistory.list(project)
    return {
      currentDir: this.currentWorkDir,
      history,
    }
  }

  /** 获取状态卡片数据（实现 CardDataProvider 接口） */
  getStatusCardData(_chatId: string): StatusCardData {
    const platformNames = Array.from(this.platforms.keys())
    const sessionCount = this.sessions.size
    const uptime = Math.floor((Date.now() - this.startTime.getTime()) / 1000)

    return {
      model: this.currentModel,
      mode: this.currentMode,
      workDir: this.currentWorkDir,
      platformNames,
      sessionCount,
      uptime,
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

  /** 创建权限处理回调（注入到 Agent） */
  private createPermissionHandler() {
    return async (
      toolName: string,
      input: Record<string, unknown>,
      options: { title?: string; displayName?: string; requestId: string }
    ): Promise<PermissionResult> => {
      // 检查是否是受保护目录（即使在 bypassPermissions 模式下也需要授权）
      const filePath = (input?.file_path as string) || (input?.path as string) || ''
      const isProtectedPath = filePath.includes('.claude/skills')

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

  /** 处理平台消息 */
  async handleMessage(msg: PlatformMessage): Promise<void> {
    try {
    const platform = this.platforms.get(msg.platform)
    if (!platform) {
      logger.error('Unknown platform', { platform: msg.platform })
      return
    }

    logger.debug('Message received', {
      platform: msg.platform,
      chatId: msg.chatId,
      userId: msg.userId,
      content: msg.content.slice(0, 50) + (msg.content.length > 50 ? '...' : '')
    })

    // 检查用户权限
    const platformConfig = this.appConfig.platforms[msg.platform as 'telegram' | 'feishu']
    if (platformConfig?.allowedUsers?.length && !platformConfig.allowedUsers.includes(msg.userId)) {
      logger.warn('Access denied', { platform: msg.platform, userId: msg.userId })
      await platform.send(msg.chatId, '无权限访问')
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

    // 检查是否是 skill 调用（以 / 开头但不是内置命令）
    if (msg.content.startsWith('/')) {
      const skillName = msg.content.slice(1).split(' ')[0]
      const skill = await this.skills.resolve(skillName)
      if (skill) {
        await this.handleSkill(msg, skill, msg.content.slice(skillName.length + 1).trim())
        return
      }
    }

    // 检查是否有活跃的对话需要停止
    const chatKey = `${msg.platform}:${msg.chatId}`
    if (this.activeChats.has(chatKey)) {
      logger.warn('Chat already in progress', { chatId: msg.chatId })
      await platform.send(msg.chatId, '⏳ 当前有对话正在进行，请等待完成或使用 /stop 停止')
      return
    }

    // 处理普通对话
    await this.processChat(msg)
    } catch (error) {
      logger.error('handleMessage error', { error: String(error), chatId: msg.chatId })
      const platform = this.platforms.get(msg.platform)
      if (platform) {
        await platform.send(msg.chatId, `❌ 处理消息时出错: ${error}`)
      }
    }
  }

  /** 思考记录（带时间戳和消息ID） */
  private thinkingRecords: Array<{ content: string; time: Date; messageId?: string }> = []
  /** 工具调用记录（tool_use + tool_result 配对，带时间戳和消息ID） */
  private toolRecords: Array<{
    toolName: string
    toolInput: unknown
    toolResult?: string
    useTime: Date
    useMessageId?: string
    resultTime?: Date
    resultMessageId?: string
  }> = []
  /** 当前对话的chatId（用于验证消息归属） */
  private auxMessageChatId?: string
  /** 是否已发送过汇总消息（防止重复发送） */
  private hasSentSummary = false

  /** 处理 Agent 事件 */
  private async handleAgentEvent(
    platform: Platform,
    chatId: string,
    event: AgentEvent,
    streamingController: StreamingController | null,
    accumulatedText: string
  ): Promise<void> {
    // 验证chatId是否变化（新对话开始时重置）
    if (this.auxMessageChatId && this.auxMessageChatId !== chatId) {
      this.resetAuxState()
    }
    this.auxMessageChatId = chatId

    switch (event.type) {
      case 'text':
        // 流式文本更新（Agent 返回的是增量，引擎已累积为完整文本）
        if (streamingController && accumulatedText) {
          await streamingController.update(accumulatedText)
        }
        break

      case 'thinking':
        // 思考过程 - 立即发送并记录
        if (event.content) {
          logger.debug('Thinking', { preview: event.content.slice(0, 100) })
          const thinkingMsg = this.formatThinkingMessage(event.content, platform.name)
          let messageId = ''
          if (platform.sendCollapsible) {
            messageId = await platform.sendCollapsible(chatId, thinkingMsg.title, thinkingMsg.content, { parseMode: 'Markdown' })
          } else {
            messageId = await platform.send(chatId, `💭 *思考过程*\n\n${event.content.slice(0, 200)}...`, { parseMode: 'Markdown' })
          }
          this.thinkingRecords.push({ content: event.content, time: new Date(), messageId })
        }
        break

      case 'tool_use':
        // 工具调用 - 立即发送并记录
        logger.debug('Tool use', { tool: event.toolName, input: event.toolInput })
        if (event.toolName) {
          const toolMsg = this.formatToolUseMessage(event.toolName, event.toolInput, platform.name)
          let messageId = ''
          if (platform.sendCollapsible) {
            messageId = await platform.sendCollapsible(chatId, toolMsg.title, toolMsg.content, { parseMode: 'Markdown' })
          } else {
            messageId = await platform.send(chatId, toolMsg.content, { parseMode: 'Markdown' })
          }
          this.toolRecords.push({
            toolName: event.toolName,
            toolInput: event.toolInput,
            useTime: new Date(),
            useMessageId: messageId
          })
        }
        break

      case 'tool_result':
        // 工具结果 - 立即发送并更新记录
        if (event.toolResult || event.content) {
          const result = String(event.toolResult || event.content || '').trim()
          // 只有非空结果才处理和发送
          if (!result) {
            logger.debug('Empty tool result, skipping')
            break
          }
          logger.debug('Tool result', { preview: result.slice(0, 100) })
          const resultMsg = this.formatToolResultMessage(event.toolName || 'unknown', result, platform.name)
          let messageId = ''
          if (platform.sendCollapsible) {
            messageId = await platform.sendCollapsible(chatId, resultMsg.title, resultMsg.content, { parseMode: 'Markdown' })
          } else {
            messageId = await platform.send(chatId, resultMsg.content, { parseMode: 'Markdown' })
          }
          // 找到最后一个没有结果的 tool 记录并添加结果
          const lastTool = this.toolRecords[this.toolRecords.length - 1]
          if (lastTool && lastTool.toolResult === undefined) {
            lastTool.toolResult = result
            lastTool.resultTime = new Date()
            lastTool.resultMessageId = messageId
          }
        }
        break

      case 'permission_request':
        // 权限请求 - 直接处理
        logger.info('Permission request', { requestId: event.requestId, tool: event.toolName })
        // 权限请求已在 createPermissionHandler 中处理
        break

      case 'error':
        // 错误信息 - 直接展示
        const errorMsg = event.error || event.content || 'unknown'
        logger.error('Agent event error', { error: errorMsg })
        await platform.send(chatId, `❌ 错误: ${errorMsg}`)
        break

      case 'done':
        // 最终消息：撤回单条消息，发送汇总消息（只发送一次）
        if (!this.hasSentSummary) {
          this.hasSentSummary = true
          await this.sendFinalSummaryMessage(platform, chatId)
        }
        break
    }
  }

  /** 重置辅助消息状态 */
  private resetAuxState(): void {
    this.thinkingRecords = []
    this.toolRecords = []
    this.auxMessageChatId = undefined
    this.hasSentSummary = false
  }

  /** 发送最终的汇总消息 */
  private async sendFinalSummaryMessage(platform: Platform, chatId: string): Promise<void> {
    const hasThinking = this.thinkingRecords.length > 0
    const hasTools = this.toolRecords.length > 0

    if (!hasThinking && !hasTools) {
      return
    }

    // 先撤回所有单条消息
    await this.deleteAuxMessages(platform, chatId)

    // 分段发送汇总消息（避免过长）
    const summaryMessages = this.formatSummaryMessages(platform.name)
    
    for (const msg of summaryMessages) {
      if (platform.sendCollapsible) {
        await platform.sendCollapsible(chatId, msg.title, msg.content, { parseMode: 'Markdown' })
      } else {
        await platform.send(chatId, `${msg.title}\n\n${msg.content}`, { parseMode: 'Markdown' })
      }
    }

    // 清空记录
    this.thinkingRecords = []
    this.toolRecords = []
  }

  /** 删除所有辅助消息（think + tool_use + tool_result） */
  private async deleteAuxMessages(platform: Platform, chatId: string): Promise<void> {
    if (!platform.deleteMessage) {
      logger.debug('Platform does not support deleteMessage', { platform: platform.name })
      return
    }

    const messageIds: string[] = []
    
    // 收集所有消息ID
    for (const record of this.thinkingRecords) {
      if (record.messageId) messageIds.push(record.messageId)
    }
    for (const record of this.toolRecords) {
      if (record.useMessageId) messageIds.push(record.useMessageId)
      if (record.resultMessageId) messageIds.push(record.resultMessageId)
    }

    if (messageIds.length === 0) {
      return
    }

    logger.debug('Deleting aux messages', { count: messageIds.length, platform: platform.name })
    
    // 批量删除消息
    for (const messageId of messageIds) {
      try {
        await platform.deleteMessage(chatId, messageId)
      } catch (error) {
        logger.error('Failed to delete message', { messageId, error: String(error) })
      }
    }
  }

  /** 格式化思考消息 */
  private formatThinkingMessage(content: string, platform: string): { title: string; content: string } {
    const title = '💭 思考过程'
    if (platform === 'telegram') {
      // Telegram: 返回纯文本内容（不含 HTML 标签），由 sendCollapsible 包装
      return { title, content }
    }
    // 其他平台使用 Markdown
    return {
      title,
      content: `**${title}**\n\n${content}`
    }
  }

  /** 格式化工具使用消息 */
  private formatToolUseMessage(toolName: string, toolInput: unknown, platform: string): { title: string; content: string } {
    // 提取 description（如果有）用于显示在标题中
    let description = ''
    if (toolInput && typeof toolInput === 'object') {
      const input = toolInput as Record<string, unknown>
      if (input.description && typeof input.description === 'string') {
        description = input.description
      }
    }

    // 构建标题：包含工具名和 description（如果有）
    const title = description
      ? `🔧 使用工具: ${toolName} - ${description}`
      : `🔧 使用工具: ${toolName}`

    let inputStr = ''
    if (toolInput) {
      if (typeof toolInput === 'string') {
        inputStr = toolInput
      } else {
        inputStr = JSON.stringify(toolInput, null, 2)
      }
    }

    if (platform === 'telegram') {
      // Telegram: 返回纯文本内容（不含 HTML 标签），由 sendCollapsible 包装
      // 内容中不再重复显示 description（已在标题中）
      const content = inputStr
        ? `${toolName}\n${inputStr}`
        : toolName
      return { title, content }
    }

    // 其他平台使用 Markdown
    const content = inputStr
      ? `**${toolName}**\n\n\`\`\`\n${inputStr}\n\`\`\``
      : `**${toolName}**`
    return { title, content }
  }

  /** 格式化工具结果消息 */
  private formatToolResultMessage(toolName: string, result: string, platform: string): { title: string; content: string } {
    const title = `📤 ${toolName} 结果`
    const truncated = result.length > 1000 ? result.slice(0, 1000) + '\n... (已截断)' : result

    if (platform === 'telegram') {
      // Telegram: 返回纯文本内容（不含 HTML 标签），由 sendCollapsible 包装
      return { title, content: truncated }
    }

    // 其他平台使用 Markdown
    return {
      title,
      content: `**${title}**\n\n\`\`\`\n${truncated}\n\`\`\``
    }
  }

  /** Telegram 消息最大长度（预留安全边距） */
  private readonly TELEGRAM_MAX_LENGTH = 3800
  /** 每条汇总消息的最大工具组数 */
  private readonly MAX_TOOLS_PER_SUMMARY = 5

  /** 格式化时间戳为可读格式 */
  private formatTime(time: Date): string {
    return time.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  }

  /** 格式化汇总消息（支持分段） */
  private formatSummaryMessages(platform: string): Array<{ title: string; content: string }> {
    const messages: Array<{ title: string; content: string }> = []
    const hasThinking = this.thinkingRecords.length > 0
    const hasTools = this.toolRecords.length > 0

    if (!hasThinking && !hasTools) {
      return messages
    }

    // 先处理 thinking 记录（通常较少，放在一条消息中）
    if (hasThinking) {
      if (platform === 'telegram') {
        let content = ''
        for (const record of this.thinkingRecords) {
          content += `[${this.formatTime(record.time)}]\n${record.content}\n\n`
        }
        messages.push({
          title: `💭 思考过程汇总 (${this.thinkingRecords.length}条)`,
          content: content.trim()
        })
      } else {
        let content = ''
        for (const record of this.thinkingRecords) {
          content += `**${this.formatTime(record.time)}**\n${record.content}\n\n`
        }
        messages.push({
          title: `💭 思考过程汇总 (${this.thinkingRecords.length}条)`,
          content: content.trim()
        })
      }
    }

    // 处理 tool 记录（可能较多，需要分段）
    if (hasTools) {
      const totalTools = this.toolRecords.length
      let currentIndex = 0
      let partNumber = 1

      while (currentIndex < totalTools) {
        const endIndex = Math.min(currentIndex + this.MAX_TOOLS_PER_SUMMARY, totalTools)
        const toolsInThisMessage = this.toolRecords.slice(currentIndex, endIndex)
        const isMultiPart = totalTools > this.MAX_TOOLS_PER_SUMMARY

        if (platform === 'telegram') {
          let content = ''
          for (let i = 0; i < toolsInThisMessage.length; i++) {
            const tool = toolsInThisMessage[i]
            const globalIndex = currentIndex + i + 1
            content += `[${globalIndex}] ${tool.toolName}\n`
            content += `调用: ${this.formatTime(tool.useTime)}\n`
            
            if (tool.toolInput) {
              let inputStr = ''
              if (typeof tool.toolInput === 'string') {
                inputStr = tool.toolInput
              } else {
                inputStr = JSON.stringify(tool.toolInput, null, 2)
              }
              if (inputStr.length > 300) {
                inputStr = inputStr.slice(0, 300) + '\n... (已截断)'
              }
              content += `输入:\n${inputStr}\n`
            }
            
            if (tool.toolResult) {
              const resultTimeStr = tool.resultTime ? ` (${this.formatTime(tool.resultTime)})` : ''
              const truncated = tool.toolResult.length > 200 
                ? tool.toolResult.slice(0, 200) + '\n... (已截断)' 
                : tool.toolResult
              content += `结果${resultTimeStr}:\n${truncated}\n`
            }
            content += '\n'
          }

          const title = isMultiPart 
            ? `🔧 使用工具汇总 (${currentIndex + 1}-${endIndex}/${totalTools})`
            : `🔧 使用工具汇总 (${totalTools}个)`
          
          messages.push({ title, content: content.trim() })
        } else {
          let content = ''
          for (let i = 0; i < toolsInThisMessage.length; i++) {
            const tool = toolsInThisMessage[i]
            const globalIndex = currentIndex + i + 1
            content += `**[${globalIndex}] ${tool.toolName}**\n`
            content += `调用: ${this.formatTime(tool.useTime)}\n`
            
            if (tool.toolInput) {
              let inputStr = ''
              if (typeof tool.toolInput === 'string') {
                inputStr = tool.toolInput
              } else {
                inputStr = JSON.stringify(tool.toolInput, null, 2)
              }
              if (inputStr.length > 300) {
                inputStr = inputStr.slice(0, 300) + '\n... (已截断)'
              }
              content += `\`\`\`\n${inputStr}\n\`\`\`\n`
            }
            
            if (tool.toolResult) {
              const resultTimeStr = tool.resultTime ? ` (${this.formatTime(tool.resultTime)})` : ''
              const truncated = tool.toolResult.length > 200 
                ? tool.toolResult.slice(0, 200) + '\n... (已截断)' 
                : tool.toolResult
              content += `📤 结果${resultTimeStr}:\n\`\`\`\n${truncated}\n\`\`\`\n`
            }
            content += '\n'
          }

          const title = isMultiPart 
            ? `🔧 使用工具汇总 (${currentIndex + 1}-${endIndex}/${totalTools})`
            : `🔧 使用工具汇总 (${totalTools}个)`
          
          messages.push({ title, content: content.trim() })
        }

        currentIndex = endIndex
        partNumber++
      }
    }

    return messages
  }

  /** HTML 转义 */
  private escapeHtml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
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
    if (platform.indicateTyping) {
      await platform.indicateTyping(msg.chatId)
    }
    // 同时添加表情反应（如果支持）
    if (platform.react && msg.messageId) {
      const emoji = msg.platform === 'feishu' ? 'OnIt' : '👀'
      reactionId = await platform.react(msg.chatId, msg.messageId, emoji) ?? undefined
    }

    const startTime = Date.now()
    let streamingController: StreamingController | null = null
    let accumulatedText = '' // 累积文本
    let costUSD: number | undefined // 成本（美元）
    let inputTokens: number | undefined // 输入 token 数
    let outputTokens: number | undefined // 输出 token 数

    // 标记对话开始
    this.activeChats.add(chatKey)
    // 记录最近的对话上下文（用于 outbox 发送）
    this.lastChatContext = { platform: msg.platform, chatId: msg.chatId }
    this.persistLastChatContext()

    try {
      // 如果支持流式发送，初始化流式控制器
      if (platform.sendStreaming) {
        streamingController = await platform.sendStreaming(msg.chatId, { parseMode: 'Markdown' })
      }

      // 调用 Agent（传递附件）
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
          }
          await this.handleAgentEvent(platform, msg.chatId, event, streamingController, accumulatedText)
        },
        msg.attachments
      )

      // 检查是否被用户停止
      if (!this.activeChats.has(chatKey)) {
        logger.info('Chat was stopped by user, skipping result', { chatId: msg.chatId })
        // 发送停止确认
        if (streamingController) {
          await streamingController.end()
        }
        return
      }

      // 更新会话
      this.sessions.setAgentSessionId(msg.platform, msg.chatId, result.sessionId)

      // 发送最终结果并结束流式消息
      const finalText = result.result || accumulatedText
      logger.debug('Agent result', { result: finalText?.slice(0, 100), length: finalText?.length })

      // 构建价格用量信息（显示在消息左下角），为0时不显示
      const hasCost = costUSD !== undefined && costUSD > 0
      const hasTokens = inputTokens !== undefined || outputTokens !== undefined
      let costInfo = ''
      if (hasCost || hasTokens) {
        const parts: string[] = []
        if (hasTokens) {
          const total = (inputTokens || 0) + (outputTokens || 0)
          parts.push(`📝 ${total.toLocaleString()} tokens`)
        }
        if (hasCost) {
          parts.push(`💰 $${costUSD!.toFixed(4)}`)
        }
        costInfo = `\n\n---\n${parts.join(' · ')}`
      }

      if (finalText && streamingController) {
        // 流式模式：更新最终文本然后结束（end() 会删除进度消息并发送结果）
        await streamingController.update(finalText + costInfo)
        await streamingController.end()
      } else if (finalText) {
        // 非流式模式，直接发送结果
        await platform.send(msg.chatId, finalText + costInfo, { parseMode: 'Markdown' })
      } else {
        logger.warn('Empty result from agent')
        // 空结果也回复给 IM
        const emptyMsg = '⚠️ Agent 返回了空结果，请稍后重试或换个方式提问'
        if (streamingController) {
          await streamingController.update(emptyMsg)
          await streamingController.end()
        } else {
          await platform.send(msg.chatId, emptyMsg)
        }
      }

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
      })
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error)
      logger.error('Agent error', { chatId: msg.chatId, error: errMsg })
      try {
        if (streamingController) {
          await streamingController.update(`❌ 错误: ${errMsg}`)
          await streamingController.end()
        } else {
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
        logger.info('New session created', { chatId })

        // 构建状态信息
        const statusLines = [
          '✅ 新会话已创建',
          '',
          `📁 目录: ${this.currentWorkDir}`,
          `🔧 模式: ${this.currentMode}`,
          `🤖 模型: ${this.currentModel}`,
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
        await this.handleDirCommand(platform, chatId, args)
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

      case 'clear':
        this.sessions.clear(platform.name, chatId)
        this.autoApproveChats.delete(`${platform.name}:${chatId}`)
        logger.info('Session cleared', { chatId })
        await platform.send(chatId, '✅ 会话已清除')
        break

      case 'mode':
        if (args && ['default', 'acceptEdits', 'bypassPermissions', 'plan'].includes(args)) {
          this.currentMode = args as PermissionMode
          // 同步到 Agent
          for (const [, agent] of this.agents) {
            if (agent.setPermissionMode) agent.setPermissionMode(args as PermissionMode)
          }
          logger.info('Mode changed', { mode: args })
          await platform.send(chatId, `✅ 权限模式已设置为: ${args}`)
        } else {
          const modes: { key: PermissionMode; label: string; desc: string }[] = [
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
        if (args) {
          this.currentModel = args
          // 同步到 Agent
          for (const [, agent] of this.agents) {
            if (agent.setModel) agent.setModel(args)
          }
          logger.info('Model changed', { model: args })
          await platform.send(chatId, `✅ 模型已设置为: ${args}`)
        } else {
          const commonModels = [
            { key: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
            { key: 'claude-opus-4-6', label: 'Opus 4.6' },
            { key: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5' },
          ]

          let modelText = `📊 *当前模型*\n▶️ ${this.currentModel}\n\n*可用模型:*`

          // 构建 InlineKeyboard
          const keyboard: { text: string; callbackData: string }[][] = []
          for (const model of commonModels) {
            const label = model.key === this.currentModel ? `✓ ${model.label}` : model.label
            keyboard.push([{ text: label, callbackData: `/model ${model.key}` }])
          }

          await platform.send(chatId, modelText, {
            parseMode: 'Markdown',
            inlineKeyboard: keyboard
          })
        }
        break

      case 'status':
        const session = this.sessions.get(platform.name, chatId)
        const isActive = this.activeChats.has(chatKey)
        let statusText = '📊 *当前状态*\n\n'
        statusText += `🤖 模型: ${this.currentModel}\n`
        statusText += `🔒 模式: ${this.currentMode}\n`
        statusText += `📁 目录: ${this.currentWorkDir}\n`
        statusText += `💬 对话中: ${isActive ? '是' : '否'}\n\n`
        if (session) {
          statusText += `*会话信息*\n`
          statusText += `ID: ${session.agentSessionId || '无'}\n`
          statusText += `项目: ${session.projectId}\n`
          statusText += `创建: ${session.createdAt.toLocaleString()}\n`
          statusText += `更新: ${session.updatedAt.toLocaleString()}`
        } else {
          statusText += `*会话信息*: 无活跃会话`
        }
        await platform.send(chatId, statusText, { parseMode: 'Markdown' })
        break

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
          this.currentModel = args
          // 同步到 Agent
          for (const [, agent] of this.agents) {
            if (agent.setModel) agent.setModel(args)
          }
          logger.info('Card action: Model changed', { model: args })
        }
        break

      case 'dir':
        // 处理目录切换命令
        if (args) {
          const parts = args.split(' ')
          const subCmd = parts[0]
          const subArgs = parts.slice(1).join(' ')

          if (subCmd === 'select' && subArgs) {
            // act:/dir select N - 选择历史记录中的第 N 个目录
            const index = parseInt(subArgs, 10)
            if (!isNaN(index) && index > 0) {
              const project = this.getCurrentProject()
              const dir = this.dirHistory.get(project, index)
              if (dir && existsSync(dir)) {
                this.setWorkDir(dir)
                this.dirHistory.add(project, dir)
                logger.info('Card action: Directory changed', { dir })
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

  /** 获取当前配置 */
  getConfig() {
    return {
      model: this.currentModel,
      mode: this.currentMode,
      workDir: this.currentWorkDir,
    }
  }

  /** 处理 /dir 命令 */
  private async handleDirCommand(platform: Platform, chatId: string, args?: string): Promise<void> {
    const project = this.getCurrentProject()

    // 无参数 - 显示当前目录和历史
    if (!args) {
      const history = this.dirHistory.list(project)

      // 其他平台使用 inlineKeyboard
      let dirText = `📁 *当前工作目录*\n\`${this.currentWorkDir}\``
      const keyboard: { text: string; callbackData: string }[][] = []

      if (history.length > 1) {
        dirText += `\n\n*历史记录:*`
        history.forEach((dir, i) => {
          const isCurrent = dir === this.currentWorkDir
          if (isCurrent) {
            dirText += `\n▶️ \`${dir}\``
          } else {
            dirText += `\n\`${dir}\``
            keyboard.push([{ text: `选择 ${dir.split(/[\\/]/).pop() || dir}`, callbackData: `/dir ${i + 1}` }])
          }
        })
      }

      await platform.send(chatId, dirText, {
        parseMode: 'Markdown',
        inlineKeyboard: keyboard.length > 0 ? keyboard : undefined
      })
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

    // 解析路径（支持相对路径）
    let newDir = args
    if (!isAbsolute(newDir)) {
      newDir = resolve(this.currentWorkDir, newDir)
    }

    // 验证目录是否存在
    if (!existsSync(newDir)) {
      await platform.send(chatId, `❌ 目录不存在: ${newDir}`)
      return
    }

    // 切换目录
    this.setWorkDir(newDir)
    this.dirHistory.add(project, newDir)

    // 清理会话（参考 cc-connect）
    this.sessions.clear(platform.name, chatId)

    logger.info('Working directory changed', { workDir: newDir })
    await platform.send(chatId, `✅ 工作目录已切换为: ${newDir}`)
  }

  /** 启动 outbox 目录监控 */
  private startOutboxWatcher(): void {
    // 先处理启动前已存在的文件
    this.processOutboxFiles()

    try {
      this.outboxWatcher = watch(this.outboxDir, (_event, filename) => {
        if (filename && filename.endsWith('.json')) {
          // 延迟处理，确保文件写入完成
          setTimeout(() => this.processOutboxFiles(), 100)
        }
      })
      logger.debug('Outbox watcher started', { dir: this.outboxDir })
    } catch (error) {
      logger.error('Failed to start outbox watcher', { error: String(error) })
    }
  }

  /** 处理 outbox 目录中的文件 */
  private processOutboxFiles(): void {
    try {
      const files = readdirSync(this.outboxDir).filter(f => f.endsWith('.json')).sort()
      for (const file of files) {
        // 跳过正在处理的文件
        if (this.outboxProcessing.has(file)) continue
        this.outboxProcessing.add(file)

        const filePath = join(this.outboxDir, file)
        try {
          const content = readFileSync(filePath, 'utf-8')
          const data = JSON.parse(content) as { image?: string; file?: string; caption?: string }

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
    } catch (error) {
      logger.error('Failed to read outbox directory', { error: String(error) })
    }
  }

  /** 处理单个 outbox 项目 */
  private async handleOutboxItem(data: { image?: string; file?: string; caption?: string }): Promise<void> {
    if (!this.lastChatContext) {
      logger.warn('No chat context for outbox item, skipping')
      return
    }

    const { platform: platformName, chatId } = this.lastChatContext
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

  /** 获取 outbox 目录路径（供外部使用） */
  getOutboxDir(): string {
    return this.outboxDir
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

        if (!this.lastChatContext) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'no active chat' }))
          return
        }

        const { platform: platformName, chatId } = this.lastChatContext
        const platform = this.platforms.get(platformName)
        if (!platform) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: `platform ${platformName} not found` }))
          return
        }

        // 发送文本
        if (body.message) {
          await platform.send(chatId, body.message)
        }

        // 发送图片
        if (body.images) {
          for (const img of body.images) {
            const buffer = Buffer.from(img.data, 'base64')
            if (platform.sendImage) {
              await platform.sendImage(chatId, buffer, undefined, img.fileName)
            } else {
              await platform.send(chatId, `[图片: ${img.fileName}]`)
            }
          }
        }

        // 发送文件
        if (body.files) {
          for (const f of body.files) {
            const buffer = Buffer.from(f.data, 'base64')
            if (platform.sendFile) {
              await platform.sendFile(chatId, buffer, f.fileName)
            } else {
              await platform.send(chatId, `[文件: ${f.fileName}]`)
            }
          }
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
