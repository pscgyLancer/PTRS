// Claude Agent 实现

import { query, listSessions as sdkListSessions } from '@anthropic-ai/claude-agent-sdk'
import type { Agent, AgentEvent, AgentConfig, AgentSessionInfo } from '../core/types.js'
import { logger } from '../utils/logger.js'

/** Claude Agent 配置 */
export interface ClaudeAgentOptions extends AgentConfig {
  cwd?: string
}

/** Claude Agent */
export class ClaudeAgent implements Agent {
  readonly name = 'claude'
  private config: ClaudeAgentOptions
  private sessions: Map<string, string> = new Map() // agentSessionId -> sessionId

  constructor(config: ClaudeAgentOptions = {}) {
    this.config = {
      model: config.model || 'claude-sonnet-4-20250514',
      permissionMode: config.permissionMode || 'acceptEdits',
      systemPrompt: config.systemPrompt || { type: 'preset', preset: 'claude_code' },
      settingSources: config.settingSources || ['project'],
      cwd: config.cwd || process.cwd(),
      ...config,
    }
    logger.info('Claude Agent initialized', {
      model: this.config.model,
      mode: this.config.permissionMode,
      cwd: this.config.cwd,
    })
  }

  /** 执行对话 */
  async chat(
    prompt: string,
    sessionId: string | null,
    onEvent: (event: AgentEvent) => void
  ): Promise<{ sessionId: string; result: string }> {
    let result = ''
    let newSessionId = ''

    try {
      logger.info('Claude query starting', { sessionId, resume: sessionId || 'new', model: this.config.model, cwd: this.config.cwd })
      const q = query({
        prompt,
        options: {
          model: this.config.model,
          cwd: this.config.cwd,
          permissionMode: this.config.permissionMode,
          systemPrompt: this.config.systemPrompt,
          settingSources: this.config.settingSources,
          resume: sessionId || undefined,
        },
      })

      // 流式处理消息，带超时
      let lastActivity = Date.now()
      for await (const msg of q) {
        lastActivity = Date.now()
        switch (msg.type) {
          case 'system':
            if (msg.subtype === 'init') {
              newSessionId = msg.session_id
              logger.debug('Session initialized', { sessionId: newSessionId, model: msg.model })
            }
            break

          case 'assistant':
            // 助手消息
            if (msg.message?.content) {
              const text = this.extractText(msg.message.content)
              if (text) {
                result += text
                onEvent({ type: 'text', content: text })
              }
            }
            break

          case 'result':
            if (msg.subtype === 'success') {
              if (msg.result) result = msg.result
              logger.debug('Query result', {
                turns: msg.num_turns,
                duration: `${msg.duration_ms}ms`,
              })
            } else {
              logger.warn('Query ended with error', { subtype: msg.subtype })
            }
            onEvent({ type: 'done', content: result })
            break
        }
      }

      // 如果没有获取到 sessionId，生成一个
      if (!newSessionId) {
        newSessionId = sessionId || `session-${Date.now()}`
      }

      return { sessionId: newSessionId, result }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error)
      logger.error('Agent chat error', { error: errMsg })
      // 确保错误事件被发送
      onEvent({ type: 'error', error: errMsg })
      onEvent({ type: 'error', error: errMsg })
      throw error
    }
  }

  /** 从消息内容中提取文本 */
  private extractText(content: unknown): string {
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content
        .filter((block): block is { type: 'text'; text: string } =>
          block && typeof block === 'object' && block.type === 'text'
        )
        .map(block => block.text)
        .join('')
    }
    return ''
  }

  /** 清除会话 */
  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  /** 设置工作目录 */
  setCwd(cwd: string): void {
    this.config.cwd = cwd
  }

  /** 设置模型 */
  setModel(model: string): void {
    this.config.model = model
  }

  /** 设置权限模式 */
  setPermissionMode(mode: AgentConfig['permissionMode']): void {
    this.config.permissionMode = mode
  }

  /** 列出 Claude Code 历史会话 */
  async listSessions(): Promise<AgentSessionInfo[]> {
    try {
      const sessions = await sdkListSessions({
        dir: this.config.cwd,
        limit: 100,
      })
      return sessions.map(s => ({
        id: s.sessionId,
        summary: s.summary || s.firstPrompt || '(无标题)',
        messageCount: 0, // SDK 不提供消息数
        modifiedAt: new Date(s.lastModified),
      }))
    } catch (error) {
      logger.error('Failed to list sessions', { error: String(error) })
      return []
    }
  }
}
