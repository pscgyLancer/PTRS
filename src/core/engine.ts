// 消息处理引擎

import type { Agent, Platform, PlatformMessage, AppConfig, PermissionMode } from './types.js'
import { SessionManager } from './session.js'
import { parseCommand, getHelpText } from './command.js'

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
  }

  /** 处理平台消息 */
  async handleMessage(msg: PlatformMessage): Promise<void> {
    const platform = this.platforms.get(msg.platform)
    if (!platform) {
      console.error(`Unknown platform: ${msg.platform}`)
      return
    }

    // 检查用户权限
    const platformConfig = this.appConfig.platforms[msg.platform as 'telegram' | 'feishu']
    if (platformConfig?.allowedUsers?.length && !platformConfig.allowedUsers.includes(msg.userId)) {
      await platform.send(msg.chatId, '无权限访问')
      return
    }

    // 解析命令
    const cmd = parseCommand(msg.content)
    if (cmd.isCommand) {
      await this.handleCommand(msg, cmd.type!, cmd.args)
      return
    }

    // 获取项目配置
    const project = this.appConfig.projects.find(p => p.platform === msg.platform)
    if (!project) {
      await platform.send(msg.chatId, '未找到项目配置')
      return
    }

    // 获取 Agent
    const agent = this.agents.get('claude')
    if (!agent) {
      await platform.send(msg.chatId, 'Agent 未初始化')
      return
    }

    // 获取或创建会话
    const session = this.sessions.getOrCreate(msg.platform, msg.chatId, project.name)

    // 发送"正在输入"提示
    await platform.send(msg.chatId, '⏳ 正在处理...')

    try {
      // 调用 Agent
      const result = await agent.chat(
        msg.content,
        session.agentSessionId,
        async (event) => {
          await this.handleAgentEvent(platform, msg.chatId, event)
        }
      )

      // 更新会话
      this.sessions.setAgentSessionId(msg.platform, msg.chatId, result.sessionId)
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error)
      await platform.send(msg.chatId, `❌ 错误: ${errMsg}`)
    }
  }

  /** 处理 Agent 事件 */
  private async handleAgentEvent(platform: Platform, chatId: string, event: { type: string; content?: string; toolName?: string }): Promise<void> {
    switch (event.type) {
      case 'tool_use':
        await platform.send(chatId, `🔧 使用工具: ${event.toolName || 'unknown'}`)
        break
      case 'error':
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

    switch (type) {
      case 'clear':
        this.sessions.clear(msg.platform, msg.chatId)
        await platform.send(msg.chatId, '✅ 会话已清除')
        break

      case 'mode':
        if (args && ['default', 'acceptEdits', 'bypassPermissions', 'plan'].includes(args)) {
          this.currentMode = args as PermissionMode
          await platform.send(msg.chatId, `✅ 权限模式已设置为: ${args}`)
        } else {
          await platform.send(msg.chatId, `当前权限模式: ${this.currentMode}\n可用: default, acceptEdits, bypassPermissions, plan`)
        }
        break

      case 'model':
        if (args) {
          this.currentModel = args
          await platform.send(msg.chatId, `✅ 模型已设置为: ${args}`)
        } else {
          await platform.send(msg.chatId, `当前模型: ${this.currentModel}`)
        }
        break

      case 'status':
        const session = this.sessions.get(msg.platform, msg.chatId)
        const status = session
          ? `会话ID: ${session.agentSessionId || '无'}\n创建时间: ${session.createdAt.toLocaleString()}\n更新时间: ${session.updatedAt.toLocaleString()}`
          : '无活跃会话'
        await platform.send(msg.chatId, `📊 状态\n模型: ${this.currentModel}\n模式: ${this.currentMode}\n${status}`)
        break

      case 'help':
        await platform.send(msg.chatId, getHelpText(), { parseMode: 'Markdown' })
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
