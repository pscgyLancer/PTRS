// Codex Agent 实现 - 通过 @openai/codex-sdk 与 OpenAI Codex 交互

import { Codex, type ThreadOptions, type ThreadEvent, type ThreadItem, type ApprovalMode, type SandboxMode, type ModelReasoningEffort, type UserInput } from '@openai/codex-sdk'
import { writeFileSync, mkdirSync, existsSync, readdirSync, readFileSync, statSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import type { Agent, AgentEvent, AgentSessionInfo, Attachment, PermissionMode, McpServerConfig } from '../core/types.js'
import { logger } from '../utils/logger.js'

/** Codex 权限模式 */
export type CodexMode = 'suggest' | 'auto-edit' | 'full-auto' | 'yolo'

/** Codex Agent 配置 */
export interface CodexAgentOptions {
  cwd?: string
  model?: string
  mode?: CodexMode
  reasoningEffort?: string
  /** OpenAI API key（优先使用；不传则 SDK 从 ~/.codex/auth.json 读取） */
  apiKey?: string
  /** OpenAI base URL */
  baseUrl?: string
}

/** 规范化模式 */
function normalizeMode(raw?: string): CodexMode {
  switch (raw?.toLowerCase().trim()) {
    case 'auto-edit': case 'autoedit': case 'auto_edit': case 'edit':
      return 'auto-edit'
    case 'full-auto': case 'fullauto': case 'full_auto': case 'auto':
      return 'full-auto'
    case 'yolo': case 'bypass': case 'bypasspermissions':
      return 'yolo'
    default:
      return 'suggest'
  }
}

/** CodexMode → SDK ApprovalMode */
function toApprovalMode(mode: CodexMode): ApprovalMode {
  switch (mode) {
    case 'auto-edit': case 'full-auto': return 'never'
    case 'yolo': return 'never'
    default: return 'on-request'
  }
}

/** CodexMode → SDK SandboxMode */
function toSandboxMode(mode: CodexMode): SandboxMode {
  switch (mode) {
    case 'auto-edit': case 'full-auto': return 'workspace-write'
    case 'yolo': return 'danger-full-access'
    default: return 'read-only'
  }
}

/** 规范化 reasoning effort */
function toReasoningEffort(raw?: string): ModelReasoningEffort | undefined {
  switch (raw?.toLowerCase().trim()) {
    case 'low': return 'low'
    case 'medium': case 'med': return 'medium'
    case 'high': return 'high'
    case 'xhigh': case 'x-high': case 'very-high': return 'xhigh'
    default: return undefined
  }
}

/** Codex Agent - 使用 @openai/codex-sdk */
export class CodexAgent implements Agent {
  readonly name = 'codex'
  private cwd: string
  private model: string
  private mode: CodexMode
  private reasoningEffort: string
  private codex: Codex

  constructor(options: CodexAgentOptions = {}) {
    this.cwd = options.cwd || process.cwd()
    this.model = options.model || ''
    this.mode = normalizeMode(options.mode)
    this.reasoningEffort = options.reasoningEffort || ''

    // SDK 会自动读取 ~/.codex/config.toml 和 ~/.codex/auth.json
    // 这里可选地传入显式覆盖
    const sdkOptions: { apiKey?: string; baseUrl?: string } = {}
    if (options.apiKey || process.env.OPENAI_API_KEY) {
      sdkOptions.apiKey = options.apiKey || process.env.OPENAI_API_KEY
    }
    if (options.baseUrl || process.env.OPENAI_BASE_URL) {
      sdkOptions.baseUrl = options.baseUrl || process.env.OPENAI_BASE_URL
    }

    this.codex = new Codex(sdkOptions)

    logger.info('Codex Agent initialized (SDK mode)', {
      model: this.model || '(default)',
      mode: this.mode,
      cwd: this.cwd,
      hasApiKey: !!sdkOptions.apiKey,
      hasBaseUrl: !!sdkOptions.baseUrl,
    })
  }

  /** 构建 ThreadOptions */
  private buildThreadOptions(model?: string, cwd?: string): ThreadOptions {
    const opts: ThreadOptions = {
      workingDirectory: cwd || this.cwd,
      skipGitRepoCheck: true,
      approvalPolicy: toApprovalMode(this.mode),
      sandboxMode: toSandboxMode(this.mode),
    }
    const m = model || this.model
    if (m) opts.model = m
    const effort = toReasoningEffort(this.reasoningEffort)
    if (effort) opts.modelReasoningEffort = effort
    return opts
  }

  /** 执行对话 */
  async chat(
    prompt: string,
    sessionId: string | null,
    onEvent: (event: AgentEvent) => void,
    attachments?: Attachment[],
    options?: { model?: string; cwd?: string }
  ): Promise<{ sessionId: string; result: string }> {
    const effectiveModel = options?.model || this.model
    const effectiveCwd = options?.cwd || this.cwd
    const threadOpts = this.buildThreadOptions(effectiveModel, effectiveCwd)
    const attachmentCount = attachments?.length || 0
    const promptLength = prompt.length

    logger.debug('Codex SDK query starting', {
      sessionId,
      resume: sessionId ? 'resume' : 'new',
      model: effectiveModel,
      cwd: effectiveCwd,
      approvalPolicy: threadOpts.approvalPolicy,
      sandboxMode: threadOpts.sandboxMode,
      reasoningEffort: threadOpts.modelReasoningEffort || 'default',
      promptLength,
      attachmentCount,
    })

    // 构建输入（处理附件为 local_image）
    const input = this.buildInput(prompt, attachments)

    // 创建或恢复 thread
    const thread = sessionId
      ? this.codex.resumeThread(sessionId, threadOpts)
      : this.codex.startThread(threadOpts)

    let result = ''
    let threadId = sessionId || ''
    let inputTokens = 0
    let outputTokens = 0
    let eventCount = 0
    const eventTypeCount: Record<string, number> = {}
    let toolUseCount = 0
    let toolResultCount = 0

    // item.id → 已发送的累积文本（用于从 item.updated 计算 delta，实现真正的流式输出）
    const itemTextSent = new Map<string, string>()

    /** 发送 reasoning/agent_message 的增量（基于 prev 比较），返回是否有 delta */
    const emitItemDelta = (
      item: { id: string; type: string; text?: string },
      kind: 'thinking' | 'text',
    ): boolean => {
      if (!item.text) return false
      const prev = itemTextSent.get(item.id) || ''
      if (item.text.length <= prev.length) return false
      const delta = item.text.slice(prev.length)
      itemTextSent.set(item.id, item.text)
      if (kind === 'text') result += delta
      onEvent({ type: kind, content: delta })
      return true
    }

    try {
      const { events } = await thread.runStreamed(input)

      for await (const event of events) {
        eventCount++
        eventTypeCount[event.type] = (eventTypeCount[event.type] || 0) + 1
        logger.debug('Codex SDK event', { type: event.type })

        switch (event.type) {
          case 'thread.started': {
            threadId = event.thread_id
            logger.info('Codex thread started', { threadId })
            break
          }

          case 'turn.started': {
            logger.debug('Codex turn started', { threadId: threadId || sessionId || '(pending)' })
            break
          }

          case 'item.started': {
            const item = event.item
            const itemType = item.type

            // agent_message / reasoning 由 item.updated/completed 处理（流式增量）
            if (itemType === 'agent_message' || itemType === 'reasoning') break

            if (itemType === 'command_execution') {
              toolUseCount++
              logger.debug('Codex tool started', {
                threadId: threadId || sessionId || '(pending)',
                toolName: 'Bash',
                itemType,
                inputLength: item.command.length,
                inputPreview: compactForLog(item.command),
              })
              onEvent({ type: 'tool_use', toolName: 'Bash', toolInput: item.command })
            } else if (itemType === 'mcp_tool_call') {
              const toolName = `${item.server}:${item.tool}`
              const argText = safeJsonStringify(item.arguments)
              toolUseCount++
              logger.debug('Codex tool started', {
                threadId: threadId || sessionId || '(pending)',
                toolName,
                itemType,
                inputLength: argText.length,
                inputPreview: compactForLog(argText),
              })
              onEvent({ type: 'tool_use', toolName, toolInput: argText })
            } else if (itemType === 'file_change') {
              const desc = item.changes.map(c => `${c.kind} ${c.path}`).join(', ')
              toolUseCount++
              logger.debug('Codex tool started', {
                threadId: threadId || sessionId || '(pending)',
                toolName: 'Patch',
                itemType,
                changeCount: item.changes.length,
                inputPreview: compactForLog(desc),
              })
              onEvent({ type: 'tool_use', toolName: 'Patch', toolInput: desc })
            } else if (itemType === 'web_search') {
              toolUseCount++
              logger.debug('Codex tool started', {
                threadId: threadId || sessionId || '(pending)',
                toolName: 'WebSearch',
                itemType,
                inputLength: item.query.length,
                inputPreview: compactForLog(item.query),
              })
              onEvent({ type: 'tool_use', toolName: 'WebSearch', toolInput: item.query })
            }
            break
          }

          case 'item.updated': {
            // 流式增量更新：reasoning 和 agent_message 在生成过程中持续触发此事件
            const item = event.item
            if (item.type === 'reasoning') {
              emitItemDelta(item, 'thinking')
            } else if (item.type === 'agent_message') {
              emitItemDelta(item, 'text')
            }
            break
          }

          case 'item.completed': {
            const item = event.item

            switch (item.type) {
              case 'reasoning': {
                // 兜底：如果 item.updated 漏发了部分增量，这里补全
                emitItemDelta(item, 'thinking')
                break
              }

              case 'agent_message': {
                // 兜底：发送最后剩余的 delta（可能 SDK 不发 item.updated）
                emitItemDelta(item, 'text')
                break
              }

              case 'command_execution': {
                const output = item.aggregated_output.trim()
                toolResultCount++
                logger.debug('Codex tool completed', {
                  threadId: threadId || sessionId || '(pending)',
                  toolName: 'Bash',
                  status: item.status,
                  outputLength: output.length,
                  outputPreview: compactForLog(output),
                })
                onEvent({
                  type: 'tool_result',
                  toolName: 'Bash',
                  toolResult: truncate(output, 500),
                })
                break
              }

              case 'mcp_tool_call': {
                const resultText = item.error?.message || safeJsonStringify(item.result) || ''
                toolResultCount++
                logger.debug('Codex tool completed', {
                  threadId: threadId || sessionId || '(pending)',
                  toolName: `${item.server}:${item.tool}`,
                  status: item.error ? 'error' : 'ok',
                  outputLength: resultText.length,
                  outputPreview: compactForLog(resultText),
                })
                onEvent({
                  type: 'tool_result',
                  toolName: `${item.server}:${item.tool}`,
                  toolResult: truncate(resultText.trim(), 500),
                })
                break
              }

              case 'file_change': {
                const desc = item.changes.map(c => `${c.kind} ${c.path}`).join('\n')
                toolResultCount++
                logger.debug('Codex tool completed', {
                  threadId: threadId || sessionId || '(pending)',
                  toolName: 'Patch',
                  status: item.status,
                  changeCount: item.changes.length,
                  outputPreview: compactForLog(desc),
                })
                onEvent({
                  type: 'tool_result',
                  toolName: 'Patch',
                  toolResult: `${item.status}: ${desc}`,
                })
                break
              }

              case 'web_search': {
                toolResultCount++
                logger.debug('Codex tool completed', {
                  threadId: threadId || sessionId || '(pending)',
                  toolName: 'WebSearch',
                  outputPreview: compactForLog(item.query),
                })
                onEvent({
                  type: 'tool_result',
                  toolName: 'WebSearch',
                  toolResult: item.query,
                })
                break
              }

              case 'error': {
                logger.warn('Codex item error', {
                  threadId: threadId || sessionId || '(pending)',
                  message: item.message,
                })
                onEvent({ type: 'error', error: item.message })
                break
              }
            }
            break
          }

          case 'turn.completed': {
            // 注意：text 已通过 item.updated/completed 增量发送，这里不再重发
            inputTokens = event.usage?.input_tokens || 0
            outputTokens = event.usage?.output_tokens || 0
            logger.info('Codex turn completed', {
              threadId: threadId || sessionId || '(pending)',
              resultLength: result.length,
              inputTokens,
              outputTokens,
            })
            onEvent({
              type: 'done',
              content: result,
              inputTokens,
              outputTokens,
            })
            break
          }

          case 'turn.failed': {
            const errMsg = event.error?.message || 'turn failed'
            logger.warn('Codex turn failed', { error: errMsg })
            onEvent({ type: 'error', error: errMsg })
            break
          }

          case 'error': {
            logger.warn('Codex stream error', { message: event.message })
            onEvent({ type: 'error', error: event.message })
            break
          }
        }
      }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error)
      logger.error('Codex chat error', { error: errMsg })
      onEvent({ type: 'error', error: errMsg })
      throw error
    }

    if (!threadId) {
      threadId = thread.id || `codex-${Date.now()}`
    }

    logger.debug('Codex chat completed', {
      threadId,
      resultLength: result.length,
      inputTokens,
      outputTokens,
      eventCount,
      eventTypeCount,
      toolUseCount,
      toolResultCount,
    })

    return { sessionId: threadId, result }
  }

  /** 构建 SDK 输入（处理附件为 local_image） */
  private buildInput(text: string, attachments?: Attachment[]): string | UserInput[] {
    if (!attachments?.length) return text

    const tempDir = join(homedir(), '.ptrs', 'attachments')
    if (!existsSync(tempDir)) {
      mkdirSync(tempDir, { recursive: true })
    }

    const inputs: UserInput[] = []

    for (const att of attachments) {
      const ts = Date.now()
      const safeName = att.name.replace(/[^a-zA-Z0-9._-]/g, '_')
      const filePath = join(tempDir, `${ts}_${safeName}`)
      const buffer = Buffer.from(att.data, 'base64')
      writeFileSync(filePath, buffer)

      if (att.type === 'image') {
        inputs.push({ type: 'local_image', path: filePath })
      }
      // 非图片文件附件在 prompt 中提及路径
      else {
        text = `[File: ${att.name} at ${filePath}]\n\n${text}`
      }
      logger.debug('Attachment saved', { path: filePath, type: att.type, size: buffer.length })
    }

    inputs.push({ type: 'text', text })
    return inputs
  }

  /** 清除会话 */
  clearSession(_sessionId: string): void {
    // codex 会话由 CLI 管理
  }

  /** 设置工作目录 */
  setCwd(cwd: string): void {
    this.cwd = cwd
  }

  /** 设置模型 */
  setModel(model: string): void {
    this.model = model
  }

  /** 设置权限模式（兼容 Claude 的 PermissionMode 和 Codex 原生模式） */
  setPermissionMode(mode: PermissionMode | string): void {
    // 先尝试 Claude PermissionMode 映射
    switch (mode) {
      case 'default': this.mode = 'suggest'; break
      case 'acceptEdits': this.mode = 'auto-edit'; break
      case 'bypassPermissions': this.mode = 'yolo'; break
      case 'plan': this.mode = 'suggest'; break
      default: this.mode = normalizeMode(mode)
    }
    logger.info('Codex mode changed', { mode: this.mode })
  }

  /** 获取当前 Codex 模式 */
  getMode(): CodexMode {
    return this.mode
  }

  /** 列出 Codex 历史会话 */
  async listSessions(): Promise<AgentSessionInfo[]> {
    try {
      const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')
      const sessionsDir = join(codexHome, 'sessions')

      if (!existsSync(sessionsDir)) return []

      const files: string[] = []
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name)
          if (entry.isDirectory()) {
            walk(full)
          } else if (entry.name.endsWith('.jsonl')) {
            files.push(full)
          }
        }
      }
      walk(sessionsDir)

      const sessions: AgentSessionInfo[] = []
      for (const f of files) {
        const info = this.parseSessionFile(f)
        if (info) sessions.push(info)
      }

      sessions.sort((a, b) => b.modifiedAt.getTime() - a.modifiedAt.getTime())
      return sessions
    } catch (error) {
      logger.error('Failed to list codex sessions', { error: String(error) })
      return []
    }
  }

  /** 解析 Codex 会话文件 */
  private parseSessionFile(path: string): AgentSessionInfo | null {
    try {
      const stat = statSync(path)
      const content = readFileSync(path, 'utf-8')
      const lines = content.split('\n')

      let sessionId = ''
      let summary = ''
      let msgCount = 0

      for (const line of lines) {
        if (!line.trim()) continue
        try {
          const entry = JSON.parse(line)
          if (entry.type === 'session_meta') {
            sessionId = entry.payload?.id || ''
          } else if (entry.type === 'response_item') {
            const payload = entry.payload
            if (payload?.role === 'user') {
              msgCount++
              const contentArr = payload.content as Array<{ type: string; text: string }> | undefined
              if (contentArr) {
                for (const c of contentArr) {
                  if (c.type === 'input_text' && c.text && !c.text.startsWith('<') && !c.text.startsWith('# AGENTS.md')) {
                    summary = c.text
                  }
                }
              }
            } else if (payload?.role === 'assistant') {
              msgCount++
            }
          }
        } catch {
          continue
        }
      }

      if (!sessionId) return null

      if ([...summary].length > 60) {
        summary = [...summary].slice(0, 60).join('') + '...'
      }

      return {
        id: sessionId,
        summary: summary || '(无标题)',
        messageCount: msgCount,
        modifiedAt: stat.mtime,
      }
    } catch {
      return null
    }
  }

  /** 获取 skill 目录列表 */
  getSkillDirs(workDir: string): string[] {
    const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')
    return [
      join(workDir, '.codex', 'skills'),
      join(workDir, '.claude', 'skills'),
      join(codexHome, 'skills'),
      join(homedir(), '.claude', 'skills'),
    ]
  }
}

/** 截断字符串 */
function truncate(s: string, maxLen: number): string {
  if (s.length <= maxLen) return s
  return s.substring(0, maxLen) + '...'
}

function safeJsonStringify(value: unknown): string {
  try {
    const s = JSON.stringify(value)
    return s || ''
  } catch {
    return String(value)
  }
}

function compactForLog(value: unknown, maxLen = 160): string {
  const text = typeof value === 'string' ? value : safeJsonStringify(value)
  return truncate(text.replace(/\s+/g, ' ').trim(), maxLen)
}
