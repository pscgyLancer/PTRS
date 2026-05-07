// Claude Agent 实现

import { query, listSessions as sdkListSessions } from '@anthropic-ai/claude-agent-sdk'
import { writeFileSync, mkdirSync, existsSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import type { Agent, AgentEvent, AgentConfig, AgentSessionInfo, Attachment, PermissionHandler, PermissionMode, McpServerConfig, ClaudeThinkingConfig } from '../core/types.js'
import { logger } from '../utils/logger.js'

/** Claude Agent 配置 */
export interface ClaudeAgentOptions extends AgentConfig {
  cwd?: string
  thinking?: ClaudeThinkingConfig
}

/** Claude Agent */
export class ClaudeAgent implements Agent {
  readonly name = 'claude'
  private config: ClaudeAgentOptions
  private sessions: Map<string, string> = new Map() // agentSessionId -> sessionId
  private permissionHandler?: PermissionHandler
  private requestCounter = 0
  private mcpServers?: Record<string, McpServerConfig>

  constructor(config: ClaudeAgentOptions = {}) {
    this.config = {
      model: config.model || 'claude-sonnet-4-20250514',
      permissions: config.permissions || { defaultMode: 'acceptEdits' },
      systemPrompt: config.systemPrompt || { type: 'preset', preset: 'claude_code' },
      settingSources: config.settingSources || ['project'],
      cwd: config.cwd || process.cwd(),
      thinking: config.thinking || { mode: 'adaptive' },
      ...config,
    }
    logger.info('Claude Agent initialized', {
      model: this.config.model,
      mode: this.config.permissions?.defaultMode,
      cwd: this.config.cwd,
      thinkingMode: this.config.thinking?.mode || 'adaptive',
    })
  }

  /** 解析 thinking 配置为 SDK ThinkingConfig 形式 */
  private resolveThinking(): { type: 'adaptive' } | { type: 'enabled'; budgetTokens: number } | { type: 'disabled' } {
    const cfg = this.config.thinking
    if (!cfg || cfg.mode === 'adaptive') return { type: 'adaptive' }
    if (cfg.mode === 'disabled') return { type: 'disabled' }
    // enabled
    return { type: 'enabled', budgetTokens: cfg.budgetTokens ?? 8000 }
  }

  /** 执行对话 */
  async chat(
    prompt: string,
    sessionId: string | null,
    onEvent: (event: AgentEvent) => void,
    attachments?: Attachment[],
    options?: { model?: string; cwd?: string }
  ): Promise<{ sessionId: string; result: string }> {
    let result = ''
    let newSessionId = ''
    let accumulatedThinking = '' // 累积思考内容（用于内部记录）

    try {
      const isBypass = this.config.permissions?.defaultMode === 'bypassPermissions'
      const handler = this.permissionHandler

      const effectiveModel = options?.model || this.config.model
      const effectiveCwd = options?.cwd || this.config.cwd

      logger.debug('Claude query starting', {
        sessionId,
        resume: sessionId || 'new',
        model: effectiveModel,
        cwd: effectiveCwd,
        attachments: attachments?.length || 0,
        permissionMode: this.config.permissions?.defaultMode,
        isBypass,
        hasHandler: !!handler,
      })

      // 构建 prompt：有附件时保存为临时文件，让 Claude Code 用 Read 工具读取
      const queryPrompt = this.buildPrompt(prompt, attachments)

      const q = query({
        prompt: queryPrompt,
        options: {
          model: effectiveModel,
          cwd: effectiveCwd,
          permissionMode: this.config.permissions?.defaultMode,
          allowDangerouslySkipPermissions: isBypass || undefined,
          systemPrompt: this.config.systemPrompt,
          settingSources: this.config.settingSources,
          resume: sessionId || undefined,
          // 思考配置（adaptive / enabled+budget / disabled，由 ~/.ptrs/config 的 claude.thinking 决定）。
          // adaptive 模式下简单问题模型可能不思考；要稳定看到折叠面板可设为
          // claude.thinking = { mode: "enabled", budgetTokens: 8000 }
          thinking: this.resolveThinking(),
          // 启用流式增量事件：以 content_block_delta（thinking_delta / text_delta）的形式
          // 实时下发推理和文本，IM 卡片才能逐字流式刷新
          includePartialMessages: true,
          // 传递 MCP 服务器配置
          mcpServers: this.mcpServers || this.config.mcpServers,
          // 传递 settings 以跳过危险模式权限提示对话框（bypassPermissions 模式需要）
          // 使用配置中的权限规则（来自 ~/.claude/settings.json 或 config.jsonc）
          // 并添加当前工作目录到权限范围
          settings: isBypass ? {
            skipDangerousModePermissionPrompt: this.config.skipDangerousModePermissionPrompt ?? true,
            permissions: {
              ...(this.config.permissions || {}),
              // 确保 allow 包含通配符规则，如 Edit(*), Write(*)
              allow: [
                ...(this.config.permissions?.allow || []).map((rule: string) =>
                  rule.includes('(') ? rule : `${rule}(*)`
                ),
              ],
              additionalDirectories: effectiveCwd ? [effectiveCwd] : [],
            },
          } : undefined,
          // bypassPermissions 模式下，添加额外的允许访问目录
          additionalDirectories: isBypass && effectiveCwd ? [effectiveCwd] : undefined,
          // 始终启用权限回调，用于处理特殊情况（如 .claude/skills/ 目录）
          canUseTool: handler
            ? async (toolName, input, opts) => {
                logger.debug('canUseTool called', { toolName, isBypass })
                const requestId = `perm-${Date.now()}-${++this.requestCounter}`
                return handler(toolName, input, {
                  title: opts.title,
                  displayName: opts.displayName,
                  requestId,
                })
              }
            : undefined,
        },
      })

      // 流式处理消息，带超时
      let lastActivity = Date.now()
      // 当 includePartialMessages=true 时，stream_event 已经把 thinking/text 增量发出，
      // assistant 消息再次提取会导致重复累积，因此用此标记避免双发。
      let streamDeltaSeen = false
      for await (const msg of q) {
        lastActivity = Date.now()
        logger.debug('SDK message', { msg: JSON.stringify(msg) })
        switch (msg.type) {
          case 'system':
            if (msg.subtype === 'init') {
              newSessionId = msg.session_id
              logger.debug('Session initialized', { sessionId: newSessionId, model: msg.model })
            } else if (msg.subtype === 'api_retry') {
              const r = msg as Record<string, unknown>
              onEvent({
                type: 'system',
                content: 'api_retry',
                retryInfo: {
                  attempt: Number(r.attempt) || 0,
                  maxRetries: Number(r.max_retries) || 10,
                  retryDelayMs: Number(r.retry_delay_ms) || 0,
                  errorStatus: Number(r.error_status) || 0,
                  error: String(r.error || 'unknown'),
                },
              })
            }
            break

          case 'stream_event': {
            // 增量事件：thinking_delta / text_delta 实时流出
            const evt = (msg as unknown as { event?: Record<string, unknown> }).event
            if (!evt) break

            // 模型开了 thinking 块但部分模型/网关只返回 signature，没有 thinking_delta。
            // 这里在 thinking 块开始时就发一个空的 thinking 事件，engine 据此渲染折叠面板和计时。
            if (evt.type === 'content_block_start') {
              const cb = evt.content_block as { type?: string } | undefined
              if (cb?.type === 'thinking') {
                streamDeltaSeen = true
                onEvent({ type: 'thinking', content: '' })
              }
            } else if (evt.type === 'content_block_delta') {
              const delta = evt.delta as { type?: string; text?: string; thinking?: string } | undefined
              if (delta?.type === 'thinking_delta' && delta.thinking) {
                streamDeltaSeen = true
                accumulatedThinking += delta.thinking
                onEvent({ type: 'thinking', content: delta.thinking })
              } else if (delta?.type === 'text_delta' && delta.text) {
                streamDeltaSeen = true
                result += delta.text
                onEvent({ type: 'text', content: delta.text })
              }
              // signature_delta：仅证明模型思考过（加密签名），不含明文。
              // 我们不发 thinking 事件（已在 content_block_start 通知过），但保留 streamDeltaSeen
              // 阻止 assistant 兜底重复处理 thinking 块
              else if (delta?.type === 'signature_delta') {
                streamDeltaSeen = true
              }
            }
            break
          }

          case 'user':
            // 用户消息（包含 tool_result）
            if (msg.message?.content) {
              const content = msg.message.content
              logger.debug('Processing user message for tool_result', { contentType: typeof content, isArray: Array.isArray(content) })

              // 提取 tool_result 内容并发送事件
              const toolResults = this.extractToolResults(content)
              logger.debug('Extracted tool_results from user message', { count: toolResults.length })
              for (const toolResult of toolResults) {
                onEvent({
                  type: 'tool_result',
                  toolName: toolResult.name,
                  toolResult: toolResult.result,
                })
              }
            }
            break

          case 'assistant':
            // 助手消息：仅提取 tool_use / tool_result（增量 JSON 不可解析，需用完整消息）。
            // thinking/text 已通过 stream_event 增量下发，不在这里再提取以避免重复。
            if (msg.message?.content) {
              const content = msg.message.content

              // 兜底：如果没有看到 stream_event delta（例如 SDK 关闭了 partial），
              // 退回到从完整消息中提取 thinking/text 一次性发出
              if (!streamDeltaSeen) {
                const thinkingText = this.extractThinking(content)
                if (thinkingText) {
                  onEvent({ type: 'thinking', content: thinkingText })
                  accumulatedThinking += (accumulatedThinking ? '\n\n' : '') + thinkingText
                }
                const text = this.extractText(content)
                if (text) {
                  result += text
                  onEvent({ type: 'text', content: text })
                }
              }

              // 提取 tool_use 内容并发送事件
              const toolUses = this.extractToolUses(content)
              for (const toolUse of toolUses) {
                onEvent({
                  type: 'tool_use',
                  toolName: toolUse.name,
                  toolInput: toolUse.input,
                })
              }

              // 提取 tool_result 内容并发送事件
              const toolResults = this.extractToolResults(content)
              for (const toolResult of toolResults) {
                onEvent({
                  type: 'tool_result',
                  toolName: toolResult.name,
                  toolResult: toolResult.result,
                })
              }
            }
            break

          case 'result':
            if (msg.subtype === 'success') {
              // 使用最终结果（如果存在且非空），避免重复累积
              // 但如果 msg.result 为空而之前累积的 result 有内容，保留累积的内容
              if (msg.result && msg.result.length > 0) {
                result = msg.result
              }
              // 提取 token 使用量
              const inputTokens = msg.usage?.input_tokens || 0
              const outputTokens = msg.usage?.output_tokens || 0
              logger.debug('Query result', {
                turns: msg.num_turns,
                duration: `${msg.duration_ms}ms`,
                finalResultLength: result.length,
                stopReason: msg.stop_reason,
                costUSD: msg.total_cost_usd,
                inputTokens,
                outputTokens,
              })
              // 传递成本和 token 信息
              onEvent({
                type: 'done',
                content: result,
                costUSD: msg.total_cost_usd,
                inputTokens,
                outputTokens,
              })
            } else {
              logger.warn('Query ended with error', { subtype: msg.subtype })
              onEvent({ type: 'done', content: result })
            }
            break
        }
      }

      // 如果没有获取到 sessionId，生成一个
      if (!newSessionId) {
        newSessionId = sessionId || `session-${Date.now()}`
      }

      logger.debug('Chat completed', {
        sessionId: newSessionId,
        resultLength: result.length,
        resultPreview: result.substring(0, 200),
      })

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

  /** 从消息内容中提取 thinking 文本 */
  private extractThinking(content: unknown): string {
    if (typeof content === 'string') return ''
    if (Array.isArray(content)) {
      const thinkingBlocks = content
        .filter((block): block is { type: 'thinking'; thinking: string } =>
          block && typeof block === 'object' && block.type === 'thinking'
        )
        .map(block => block.thinking)
        .join('\n\n')
      return thinkingBlocks
    }
    return ''
  }

  /** 从消息内容中提取 tool_use */
  private extractToolUses(content: unknown): Array<{ name: string; input: unknown }> {
    if (typeof content === 'string') return []
    if (Array.isArray(content)) {
      return content
        .filter((block): block is { type: 'tool_use'; name: string; input: unknown } =>
          block && typeof block === 'object' && block.type === 'tool_use'
        )
        .map(block => ({ name: block.name, input: block.input }))
    }
    return []
  }

  /** 从消息内容中提取 tool_result */
  private extractToolResults(content: unknown): Array<{ name: string; result: string }> {
    if (typeof content === 'string') return []
    if (Array.isArray(content)) {
      return content
        .filter((block): block is { type: 'tool_result'; tool_use_id?: string; content?: string } =>
          block && typeof block === 'object' && block.type === 'tool_result'
        )
        .map(block => {
          // 从 tool_use_id 提取工具名称 (格式: "tool_name:index")
          const toolName = block.tool_use_id?.split(':')[0] || 'unknown'
          return { name: toolName, result: block.content || '' }
        })
    }
    return []
  }

  /** 从消息内容中提取文本 */
  private extractText(content: unknown): string {
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      // 只提取 text 类型的内容，不提取 thinking（思考过程不发送到 IM）
      const textBlocks = content
        .filter((block): block is { type: 'text'; text: string } =>
          block && typeof block === 'object' && block.type === 'text'
        )
        .map(block => block.text)
        .join('')

      return textBlocks
    }
    return ''
  }

  /** 构建 prompt：有附件时保存为临时文件，将文件路径嵌入 prompt 文本 */
  private buildPrompt(text: string, attachments?: Attachment[]): string {
    if (!attachments?.length) return text

    // 确保临时目录存在
    const tempDir = join(homedir(), '.ptrs', 'attachments')
    if (!existsSync(tempDir)) {
      mkdirSync(tempDir, { recursive: true })
    }

    const parts: string[] = []

    for (const att of attachments) {
      const ts = Date.now()
      const safeName = att.name.replace(/[^a-zA-Z0-9._-]/g, '_')
      const filePath = join(tempDir, `${ts}_${safeName}`)
      const buffer = Buffer.from(att.data, 'base64')
      writeFileSync(filePath, buffer)

      if (att.type === 'image') {
        parts.push(`[用户发送了一张图片，已保存到 ${filePath}，请用 Read 工具查看并分析图片内容]`)
      } else if (att.mimeType === 'application/pdf') {
        parts.push(`[用户发送了一个 PDF 文件: ${att.name}，已保存到 ${filePath}，请用 Read 工具查看]`)
      } else {
        parts.push(`[用户发送了一个文件: ${att.name} (${att.mimeType})，已保存到 ${filePath}]`)
      }
      logger.debug('Attachment saved', { path: filePath, type: att.type, size: buffer.length })
    }

    if (text) {
      parts.push(text)
    }

    return parts.join('\n\n')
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
  setPermissionMode(mode: PermissionMode): void {
    const oldMode = this.config.permissions?.defaultMode
    this.config.permissions = { ...this.config.permissions, defaultMode: mode }
    logger.info('Permission mode changed', { oldMode, newMode: mode, bypass: mode === 'bypassPermissions' })
  }

  /** 设置权限处理回调（由 Engine 注入） */
  setPermissionHandler(handler: PermissionHandler): void {
    this.permissionHandler = handler
  }

  /** 设置 MCP 服务器配置 */
  setMcpServers(servers: Record<string, McpServerConfig>): void {
    this.mcpServers = servers
    logger.info('MCP servers updated', { count: Object.keys(servers).length })
  }

  /** 获取当前 MCP 服务器配置 */
  getMcpServers(): Record<string, McpServerConfig> | undefined {
    return this.mcpServers || this.config.mcpServers
  }

  /** 追加系统提示内容 */
  appendSystemPrompt(text: string): void {
    const sp = this.config.systemPrompt
    if (typeof sp === 'object' && sp?.type === 'preset') {
      sp.append = sp.append ? `${sp.append}\n\n${text}` : text
    } else if (typeof sp === 'string') {
      this.config.systemPrompt = `${sp}\n\n${text}`
    } else {
      this.config.systemPrompt = { type: 'preset', preset: 'claude_code', append: text }
    }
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

  /** 获取 skill 目录列表 */
  getSkillDirs(workDir: string): string[] {
    const dirs: string[] = []
    // 项目级 skills
    dirs.push(join(workDir, '.claude', 'skills'))
    // 全局 skills
    dirs.push(join(homedir(), '.claude', 'skills'))
    return dirs
  }
}
