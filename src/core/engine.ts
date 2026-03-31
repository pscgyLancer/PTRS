// 消息处理引擎

import { existsSync } from 'fs'
import { isAbsolute, resolve } from 'path'
import { homedir } from 'os'
import type { Agent, Platform, PlatformMessage, AppConfig, PermissionMode, StreamingController, DirCardData, StatusCardData, SessionListCardData, SkillsCardData, UsageCardData } from './types.js'
import { SessionManager } from './session.js'
import { parseCommand, getHelpText } from './command.js'
import { logger } from '../utils/logger.js'
import { DirHistory } from './dir-history.js'
import { SkillRegistry, buildSkillInvocationPrompt, type Skill } from './skill.js'

/** 引擎配置 */
export interface EngineConfig {
  appConfig: AppConfig & { projects: { name: string; platform: string; workDir: string }[] }
  agents: Map<string, Agent>
  platforms: Map<string, Platform>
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
  private usageStats: Map<string, { requests: number; tokens: number; lastUsed: Date }>
  private activeChats: Set<string>
  private skills: SkillRegistry
  private startTime: Date

  constructor(config: EngineConfig) {
    this.sessions = new SessionManager()
    this.agents = config.agents
    this.platforms = config.platforms
    this.appConfig = config.appConfig
    this.currentMode = config.appConfig.agent.permissionMode || 'acceptEdits'
    this.currentModel = config.appConfig.agent.model || 'claude-sonnet-4-20250514'
    this.baseWorkDir = config.appConfig.projects[0]?.workDir || process.cwd()
    this.currentWorkDir = this.baseWorkDir

    // 初始化目录历史（按项目分组）
    const projectName = config.appConfig.projects[0]?.name || 'default'
    this.dirHistory = new DirHistory()
    const history = this.dirHistory.list(projectName)
    if (history.length > 0) {
      this.currentWorkDir = history[0]
    }
    this.dirHistory.add(projectName, this.currentWorkDir)

    // 初始化 skill 注册表
    this.skills = new SkillRegistry()
    this.skills.setDirs(this.getSkillDirs())

    this.usageStats = new Map()
    this.activeChats = new Set()
    this.startTime = new Date()
    logger.info('Engine initialized', {
      model: this.currentModel,
      mode: this.currentMode,
      workDir: this.currentWorkDir,
      project: projectName
    })
  }

  /** 获取 skill 目录（项目级 + 全局） */
  private getSkillDirs(): string[] {
    const dirs: string[] = []
    // 项目级 skills
    dirs.push(resolve(this.currentWorkDir, '.claude', 'skills'))
    // 全局 skills
    dirs.push(resolve(homedir(), '.claude', 'skills'))
    return dirs
  }

  /** 获取当前项目名称 */
  private getCurrentProject(): string {
    return this.appConfig.projects[0]?.name || 'default'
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
      projectName: this.getCurrentProject(),
      platformNames,
      sessionCount,
      uptime,
    }
  }

  /** 获取会话列表卡片数据（实现 CardDataProvider 接口） */
  async getSessionListCardData(chatId: string, page: number = 1): Promise<SessionListCardData> {
    const agent = this.agents.get('claude')
    const agentName = agent?.name || 'Claude'
    const currentSessionId = this.sessions.get('feishu', chatId)?.agentSessionId || null

    // 调用 agent.listSessions() 获取 Claude Code 历史会话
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
    const globalDir = resolve(homedir(), '.claude', 'skills')
    const projectDir = resolve(this.currentWorkDir, '.claude', 'skills')

    const builtinTools = ['Bash', 'Edit', 'Read', 'Glob', 'Grep', 'LS']
    const projectSkills = skills
      .filter(s => s.source.startsWith(projectDir))
      .map(s => ({ name: s.name, description: s.description }))
    const globalSkills = skills
      .filter(s => s.source.startsWith(globalDir))
      .map(s => ({ name: s.name, description: s.description }))

    return { builtinTools, projectSkills, globalSkills, projectDir, globalDir }
  }

  /** 获取使用统计卡片数据 */
  getUsageCardData(chatId: string): UsageCardData {
    const chatKey = `feishu:${chatId}`
    const stats = this.usageStats.get(chatKey)
    if (!stats) {
      return { requests: 0, lastUsed: null }
    }
    return { requests: stats.requests, lastUsed: stats.lastUsed }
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

  /** 处理 Agent 事件 */
  private async handleAgentEvent(
    platform: Platform,
    chatId: string,
    event: { type: string; content?: string; toolName?: string },
    streamingController: StreamingController | null,
    accumulatedText: string
  ): Promise<void> {
    switch (event.type) {
      case 'text':
        // 流式文本更新（Agent 返回的是增量，引擎已累积为完整文本）
        if (streamingController && accumulatedText) {
          await streamingController.update(accumulatedText)
        }
        break
      case 'tool_use':
        logger.debug('Tool use', { tool: event.toolName })
        // 如果有流式控制器且支持 appendToolUse，整合到卡片中
        if (streamingController?.appendToolUse) {
          await streamingController.appendToolUse(event.toolName || 'unknown')
        } else {
          await platform.send(chatId, `🔧 使用工具: ${event.toolName || 'unknown'}`)
        }
        break
      case 'error':
        logger.error('Agent event error', { content: event.content })
        await platform.send(chatId, `❌ 错误: ${event.content || 'unknown'}`)
        break
      case 'done':
        // 最终消息会在 chat 返回后处理
        break
    }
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
    const agent = this.agents.get('claude')
    if (!agent) {
      logger.error('Agent not initialized')
      await platform.send(msg.chatId, 'Agent 未初始化')
      return
    }

    // 获取或创建会话
    const session = this.sessions.getOrCreate(msg.platform, msg.chatId, project.name)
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

    // 标记对话开始
    this.activeChats.add(chatKey)

    try {
      // 如果支持流式发送，初始化流式控制器
      if (platform.sendStreaming) {
        streamingController = await platform.sendStreaming(msg.chatId, { parseMode: 'Markdown' })
      }

      // 调用 Agent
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
          await this.handleAgentEvent(platform, msg.chatId, event, streamingController, accumulatedText)
        }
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

      // 发送最终结果（优先使用累积文本）
      const finalText = result.result || accumulatedText
      logger.debug('Agent result', { result: finalText?.slice(0, 100), length: finalText?.length })
      if (finalText) {
        if (streamingController) {
          await streamingController.update(finalText)
          await streamingController.end()
        } else {
          await platform.send(msg.chatId, finalText, { parseMode: 'Markdown' })
        }
      } else {
        logger.warn('Empty result from agent')
      }

      // 移除表情反应
      if (platform.unreact && msg.messageId) {
        await platform.unreact(msg.chatId, msg.messageId, reactionId)
      }

      const duration = Date.now() - startTime
      logger.info('Agent response completed', {
        chatId: msg.chatId,
        sessionId: result.sessionId,
        duration: `${duration}ms`
      })

      // 更新使用统计
      this.updateUsageStats(chatKey, duration)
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

    // 立即发起表情反应（完全后台执行，不阻塞）
    if (platform.react && platform.unreact && msg.messageId) {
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
    return this.executeCommand(platform, msg.chatId, type, args)
  }

  /** 执行命令 */
  private async executeCommand(platform: Platform, chatId: string, type: string, args?: string): Promise<void> {
    const chatKey = `${platform.name}:${chatId}`

    switch (type) {
      case 'new':
        // 创建新会话并可选地开始对话
        this.sessions.clear(platform.name, chatId)
        logger.info('New session created', { chatId })
        if (args) {
          await platform.send(chatId, '✅ 新会话已创建，开始处理...')
          // 创建临时消息对象来触发对话
          const tempMsg: PlatformMessage = {
            platform: platform.name,
            chatId,
            userId: 'command',
            content: args,
          }
          await this.handleMessage(tempMsg)
        } else {
          await platform.send(chatId, '✅ 新会话已创建')
        }
        break

      case 'sessions':
        // 列出 Claude Code 历史会话
        const agent2 = this.agents.get('claude')
        if (agent2?.listSessions) {
          const sessionList = await agent2.listSessions()
          if (sessionList.length === 0) {
            await platform.send(chatId, '📋 暂无历史会话')
          } else {
            const currentSid = this.sessions.get(platform.name, chatId)?.agentSessionId
            const lines = sessionList.slice(0, 20).map((s, i) => {
              const active = s.id === currentSid ? ' ✓' : ''
              return `${i + 1}. ${s.summary}${active}\n   ${s.modifiedAt.toLocaleString()} | ${s.id.slice(0, 8)}...`
            }).join('\n\n')
            const keyboard = sessionList.slice(0, 20).map((s, i) => [{
              text: `${s.id === currentSid ? '✓ ' : ''}${i + 1}. ${s.summary.slice(0, 20)}`,
              callbackData: `/switch ${i + 1}`,
            }])
            await platform.send(chatId, `📋 Claude Code 历史会话 (${sessionList.length}):\n\n${lines}`, {
              parseMode: 'Markdown',
              inlineKeyboard: keyboard,
            })
          }
        } else {
          await platform.send(chatId, '📋 当前 Agent 不支持会话列表')
        }
        break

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
          const agent3 = this.agents.get('claude')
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

      case 'usage':
        // 查看使用情况统计
        await platform.send(chatId, this.getUsageStats(chatKey), { parseMode: 'Markdown' })
        break

      case 'clear':
        this.sessions.clear(platform.name, chatId)
        logger.info('Session cleared', { chatId })
        await platform.send(chatId, '✅ 会话已清除')
        break

      case 'mode':
        if (args && ['default', 'acceptEdits', 'bypassPermissions', 'plan'].includes(args)) {
          this.currentMode = args as PermissionMode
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
        const stats = this.usageStats.get(chatKey)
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
          statusText += `更新: ${session.updatedAt.toLocaleString()}\n\n`
        } else {
          statusText += `*会话信息*: 无活跃会话\n\n`
        }
        if (stats) {
          statusText += `*使用统计*\n`
          statusText += `请求数: ${stats.requests}\n`
          statusText += `最后使用: ${stats.lastUsed.toLocaleString()}`
        }
        await platform.send(chatId, statusText, { parseMode: 'Markdown' })
        break

      case 'help':
        // 如果是飞书平台且支持帮助卡片，使用卡片发送
        if (platform.name === 'feishu' && 'sendHelpCard' in platform) {
          await (platform as { sendHelpCard: (chatId: string, groupKey?: string) => Promise<void> }).sendHelpCard(chatId, args)
        } else {
          await platform.send(chatId, getHelpText(), { parseMode: 'Markdown' })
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
          logger.info('Card action: Mode changed', { mode: args })
        }
        break

      case 'model':
        if (args) {
          this.currentModel = args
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
                this.currentWorkDir = dir
                this.dirHistory.add(project, dir)
                logger.info('Card action: Directory changed', { dir })
              }
            }
          } else if (subCmd === 'prev') {
            // act:/dir prev - 切换到上一个目录
            const project = this.getCurrentProject()
            const prevDir = this.dirHistory.previous(project)
            if (prevDir && existsSync(prevDir)) {
              this.currentWorkDir = prevDir
              logger.info('Card action: Directory changed to previous', { dir: prevDir })
            }
          } else if (subCmd === 'reset') {
            // act:/dir reset - 重置到基础目录
            this.currentWorkDir = this.baseWorkDir
            const project = this.getCurrentProject()
            this.dirHistory.add(project, this.baseWorkDir)
            logger.info('Card action: Directory reset', { dir: this.baseWorkDir })
          }
        }
        break

      case 'switch':
        // 切换到指定会话
        if (args) {
          const agent3 = this.agents.get('claude')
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
  private updateUsageStats(chatKey: string, duration: number): void {
    const stats = this.usageStats.get(chatKey)
    if (stats) {
      stats.requests++
      stats.lastUsed = new Date()
    } else {
      this.usageStats.set(chatKey, {
        requests: 1,
        tokens: 0,
        lastUsed: new Date(),
      })
    }
  }

  /** 获取使用情况统计 */
  private getUsageStats(chatKey: string): string {
    const stats = this.usageStats.get(chatKey)
    if (!stats) {
      return '📊 *使用情况*\n\n暂无使用记录'
    }
    return `📊 *使用情况*\n\n` +
      `请求次数: ${stats.requests}\n` +
      `最后使用: ${stats.lastUsed.toLocaleString()}`
  }

  /** 获取可用技能列表 */
  private async getSkillsText(): Promise<string> {
    const skills = await this.skills.listAll()
    const globalDir = resolve(homedir(), '.claude', 'skills')
    const projectDir = resolve(this.currentWorkDir, '.claude', 'skills')

    let text = `🔧 *可用技能/工具*\n\n`

    // Claude Code 内置工具
    text += `*Claude Code 内置工具:*\n` +
      `• Bash - 执行 shell 命令\n` +
      `• Edit - 编辑文件\n` +
      `• Read - 读取文件\n` +
      `• Glob - 文件搜索\n` +
      `• Grep - 内容搜索\n` +
      `• LS - 列出目录\n\n`

    // 自定义 skills
    if (skills.length === 0) {
      text += `*自定义 Skills:* 无\n\n` +
        `提示: 在 \`.claude/skills/\` 目录下创建 SKILL.md 文件添加自定义 skills`
    } else {
      text += `*自定义 Skills (${skills.length}个):*\n`

      // 按来源分组
      const projectSkills = skills.filter(s => s.source.startsWith(projectDir))
      const globalSkills = skills.filter(s => s.source.startsWith(globalDir))

      if (projectSkills.length > 0) {
        text += `\n📁 项目级 (${projectDir}):\n`
        for (const s of projectSkills) {
          text += `  /${s.name} — ${s.description}\n`
        }
      }

      if (globalSkills.length > 0) {
        text += `\n🌐 全局 (${globalDir}):\n`
        for (const s of globalSkills) {
          text += `  /${s.name} — ${s.description}\n`
        }
      }

      text += `\n💡 使用 "/<skill-name>" 调用 skill`
    }

    return text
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
      let dirText = `📁 *当前工作目录*\n\`${this.currentWorkDir}\``
      const keyboard: { text: string; callbackData: string }[][] = []

      if (history.length > 1) {
        dirText += `\n\n*历史记录:*`
        history.forEach((dir, i) => {
          const marker = dir === this.currentWorkDir ? '▶️' : `${i + 1}.`
          dirText += `\n${marker} \`${dir}\``
        })
        dirText += `\n\n*快速切换:*`

        // 每行4个按钮
        for (let i = 0; i < history.length; i += 4) {
          const row: { text: string; callbackData: string }[] = []
          for (let j = i; j < Math.min(i + 4, history.length); j++) {
            const label = history[j] === this.currentWorkDir ? `📍 ${j + 1}` : `${j + 1}`
            row.push({ text: label, callbackData: `/dir ${j + 1}` })
          }
          keyboard.push(row)
        }
      }

      await platform.send(chatId, dirText, {
        parseMode: 'Markdown',
        inlineKeyboard: keyboard.length > 0 ? keyboard : undefined
      })
      return
    }

    const arg = args.trim().toLowerCase()

    // 处理特殊命令
    if (arg === 'reset') {
      // 重置到基础目录
      this.currentWorkDir = this.baseWorkDir
      this.sessions.clear(platform.name, chatId)
      logger.info('Working directory reset', { workDir: this.currentWorkDir })
      await platform.send(chatId, `✅ 已重置到基础目录: ${this.currentWorkDir}`)
      return
    }

    if (arg === '-') {
      // 切换到上一个目录
      const prevDir = this.dirHistory.previous(project)
      if (!prevDir) {
        await platform.send(chatId, '❌ 没有上一个目录')
        return
      }
      args = prevDir
    }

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
    this.currentWorkDir = newDir
    this.dirHistory.add(project, newDir)

    // 清理会话（参考 cc-connect）
    this.sessions.clear(platform.name, chatId)

    logger.info('Working directory changed', { workDir: newDir })
    await platform.send(chatId, `✅ 工作目录已切换为: ${newDir}`)
  }
}
