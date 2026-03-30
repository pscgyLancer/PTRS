// 消息处理引擎

import type { Agent, Platform, PlatformMessage, AppConfig, PermissionMode, StreamingController } from './types.js'
import { SessionManager } from './session.js'
import { parseCommand, getHelpText } from './command.js'
import { logger } from '../utils/logger.js'

/** 引擎配置 */
export interface EngineConfig {
  appConfig: AppConfig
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

  constructor(config: EngineConfig) {
    this.sessions = new SessionManager()
    this.agents = config.agents
    this.platforms = config.platforms
    this.appConfig = config.appConfig
    this.currentMode = config.appConfig.agent.permissionMode || 'acceptEdits'
    this.currentModel = config.appConfig.agent.model || 'claude-sonnet-4-20250514'
    logger.info('Engine initialized', { model: this.currentModel, mode: this.currentMode })
  }

  /** 处理平台消息 */
  async handleMessage(msg: PlatformMessage): Promise<void> {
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

    // 解析命令
    const cmd = parseCommand(msg.content)
    if (cmd.isCommand) {
      logger.info('Command received', { type: cmd.type, args: cmd.args })
      await this.handleCommand(msg, cmd.type!, cmd.args)
      return
    }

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
      const emoji = msg.platform === 'feishu' ? 'OnIt' : '👨‍💻'
      reactionId = await platform.react(msg.chatId, msg.messageId, emoji) ?? undefined
    }

    const startTime = Date.now()
    let streamingController: StreamingController | null = null
    let accumulatedText = '' // 累积文本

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
          // 累积文本
          if (event.type === 'text' && event.content) {
            accumulatedText += event.content
          }
          await this.handleAgentEvent(platform, msg.chatId, event, streamingController, accumulatedText)
        }
      )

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
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error)
      logger.error('Agent error', { chatId: msg.chatId, error: errMsg })
      if (streamingController) {
        await streamingController.update(`❌ 错误: ${errMsg}`)
        await streamingController.end()
      } else {
        await platform.send(msg.chatId, `❌ 错误: ${errMsg}`)
      }
      // 出错时也移除表情
      if (platform.unreact && msg.messageId) {
        await platform.unreact(msg.chatId, msg.messageId, reactionId)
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
        // 流式文本更新（使用累积的完整文本）
        if (streamingController && accumulatedText) {
          await streamingController.update(accumulatedText)
        }
        break
      case 'tool_use':
        logger.debug('Tool use', { tool: event.toolName })
        await platform.send(chatId, `🔧 使用工具: ${event.toolName || 'unknown'}`)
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
    switch (type) {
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
          await platform.send(chatId, `当前权限模式: ${this.currentMode}\n可用: default, acceptEdits, bypassPermissions, plan`)
        }
        break

      case 'model':
        if (args) {
          this.currentModel = args
          logger.info('Model changed', { model: args })
          await platform.send(chatId, `✅ 模型已设置为: ${args}`)
        } else {
          await platform.send(chatId, `当前模型: ${this.currentModel}`)
        }
        break

      case 'status':
        const session = this.sessions.get(platform.name, chatId)
        const status = session
          ? `会话ID: ${session.agentSessionId || '无'}\n创建时间: ${session.createdAt.toLocaleString()}\n更新时间: ${session.updatedAt.toLocaleString()}`
          : '无活跃会话'
        await platform.send(chatId, `📊 状态\n模型: ${this.currentModel}\n模式: ${this.currentMode}\n${status}`)
        break

      case 'help':
        await platform.send(chatId, getHelpText(), { parseMode: 'Markdown' })
        break
    }
  }

  /** 获取当前配置 */
  getConfig() {
    return {
      model: this.currentModel,
      mode: this.currentMode,
    }
  }
}
