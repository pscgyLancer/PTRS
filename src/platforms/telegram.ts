// Telegram 平台实现

import { Bot, Context, BotError, InlineKeyboard, Keyboard, InputFile } from 'grammy'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { ProxyAgent } from 'undici'
import type { Platform, PlatformMessage, MessageHandler, SendOptions, TelegramConfig, StreamingController, InlineKeyboardRow, Attachment } from '../core/types.js'
import { logger } from '../utils/logger.js'

// ============== 帮助菜单类型定义 ==============

interface HelpMenuItem {
  command: string
  desc: string
  action: string
}

interface HelpMenuGroup {
  key: string
  title: string
  items: HelpMenuItem[]
}

/** 帮助菜单分组定义 */
const helpMenuGroups: HelpMenuGroup[] = [
  {
    key: 'session',
    title: '💬 会话',
    items: [
      { command: '/new', desc: '创建新会话', action: 'act:/new' },
      { command: '/sessions', desc: '列出活跃会话', action: 'act:/sessions' },
      { command: '/clear', desc: '清除当前会话', action: 'act:/clear' },
      { command: '/stop', desc: '停止对话', action: 'act:/stop' },
      { command: '/switch', desc: '切换会话', action: 'act:/switch' },
    ],
  },
  {
    key: 'config',
    title: '⚙️ 配置',
    items: [
      { command: '/mode', desc: '设置权限模式', action: 'act:/mode' },
      { command: '/model', desc: '设置模型', action: 'act:/model' },
      { command: '/dir', desc: '切换工作目录', action: 'act:/dir' },
    ],
  },
  {
    key: 'info',
    title: '🛠️ 工具',
    items: [
      { command: '/skills', desc: '列出可用技能', action: 'act:/skills' },
      { command: '/mcp', desc: '管理 MCP 服务器', action: 'act:/mcp' },
      { command: '/loop', desc: '循环执行命令 (例: /loop 5m /git-push)', action: 'act:/loop' },
    ],
  },
  {
    key: 'system',
    title: '📊 系统',
    items: [
      { command: '/status', desc: '查看当前状态', action: 'act:/status' },
      { command: '/reload', desc: '重新加载配置', action: 'act:/reload' },
      { command: '/restart', desc: '重新编译并重启', action: 'act:/restart' },
    ],
  },
]

/**
 * 底部快捷菜单定义（唯一数据源）
 * - command: 命令名（不含 /）
 * - label: 底部键盘按钮中文文案
 * - desc: Bot Command Menu 描述
 * - 二维数组每个子数组对应键盘一行
 */
const menuCommands: { command: string; label: string; desc: string }[][] = [
  [
    { command: 'new', label: '新会话', desc: '创建新会话' },
    { command: 'sessions', label: '历史会话', desc: '历史会话' },
    { command: 'stop', label: '停止对话', desc: '停止对话' },
  ],
  [
    { command: 'mode', label: '权限模式', desc: '权限模式' },
    { command: 'model', label: '切换模型', desc: '设置模型' },
    { command: 'dir', label: '工作目录', desc: '工作目录' },
  ],
  [
    { command: 'skills', label: '技能列表', desc: '技能列表' },
    { command: 'mcp', label: 'MCP', desc: '管理 MCP 服务器' },
    { command: 'loop', label: '循环执行', desc: '循环执行命令 (例: /loop 5m /git-push)' },
    { command: 'status', label: '当前状态', desc: '当前状态' },
    { command: 'git_push', label: '提交推送', desc: '提交并推送变更' },
  ],
  [
    { command: 'clear', label: '清除会话', desc: '清除会话' },
    { command: 'reload', label: '重载配置', desc: '重新加载配置' },
    { command: 'restart', label: '重启进程', desc: '重新编译并重启进程' },
    { command: 'help', label: '帮助', desc: '帮助中心' },
  ],
]

/** 中文标签 → /command 映射（自动生成） */
const menuButtonMap: Record<string, string> = Object.fromEntries(
  menuCommands.flat().map(c => [c.label, `/${c.command}`])
)

/** 底部快捷菜单键盘（自动生成） */
const menuKeyboard = (() => {
  const kb = new Keyboard()
  menuCommands.forEach((row, i) => {
    if (i > 0) kb.row()
    row.forEach(c => kb.text(c.label))
  })
  return kb.resized().persistent()
})()

/** Telegram 消息限制常量 */
const TG_LIMITS = {
  MAX_MESSAGE_LENGTH: 4096,
  MAX_EDIT_LENGTH: 4096,
  // 编辑消息有频率限制，实际测试约 20次/分钟
  EDIT_RATE_LIMIT: 20,
  EDIT_WINDOW_MS: 60000,
} as const

/** 重试配置 */
const RETRY_CONFIG = {
  MAX_RETRIES: 3,          // 最大重试次数
  BASE_DELAY_MS: 1000,     // 基础延迟（毫秒）
  MAX_DELAY_MS: 5000,      // 最大延迟
  DELETE_RETRIES: 5,       // 删除消息重试次数（必须成功）
} as const

/** 检查 Markdown 实体是否全部闭合（针对 Telegram 旧版 Markdown） */
function isMarkdownBalanced(text: string): boolean {
  // 移除转义字符
  const stripped = text.replace(/\\./g, '')
  // 三反引号代码块必须成对
  const triple = (stripped.match(/```/g) || []).length
  if (triple % 2 !== 0) return false
  // 移除完整代码块后再检查其他实体，避免代码块内字符干扰
  const noBlock = stripped.replace(/```[\s\S]*?```/g, '')
  if ((noBlock.match(/`/g) || []).length % 2 !== 0) return false
  const noInline = noBlock.replace(/`[^`\n]*`/g, '')
  if ((noInline.match(/\*/g) || []).length % 2 !== 0) return false
  if ((noInline.match(/_/g) || []).length % 2 !== 0) return false
  // 链接 [..](..) 的方括号成对
  if ((noInline.match(/\[/g) || []).length !== (noInline.match(/\]/g) || []).length) return false
  return true
}

/** 在 maxLen 之前寻找安全切分位置：换行优先、且 Markdown 实体已闭合 */
function findSafeSplit(text: string, maxLen: number): number {
  if (text.length <= maxLen) return text.length

  // 候选切点：双换行 > 单换行 > 硬切
  let pos = text.lastIndexOf('\n\n', maxLen)
  if (pos < maxLen * 0.5) {
    pos = text.lastIndexOf('\n', maxLen)
    if (pos < maxLen * 0.5) pos = maxLen
  }

  // 若实体不平衡，继续向前回退到上一个换行
  let guard = 0
  while (pos > 0 && guard++ < 50 && !isMarkdownBalanced(text.slice(0, pos))) {
    const prev = text.lastIndexOf('\n', pos - 1)
    if (prev <= 0) break
    pos = prev
  }

  return pos > 0 ? pos : maxLen
}

/** 带指数退避的重试函数 */
async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries: number = RETRY_CONFIG.MAX_RETRIES,
  operationName: string = 'operation'
): Promise<T> {
  let lastError: Error | undefined

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn()
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
      const errStr = lastError.message

      // "not modified" 是正常情况（内容未变化），静默返回
      if (errStr.includes('not modified') || errStr.includes('Bad Request: message is not modified')) {
        return undefined as T
      }

      // Markdown/HTML 解析错误是确定性的，重试无意义，立刻抛出让上层降级
      if (errStr.includes("can't parse entities")) {
        throw lastError
      }

      const isLastAttempt = attempt === maxRetries

      if (isLastAttempt) {
        logger.warn(`${operationName} failed after ${maxRetries} attempts`, { error: lastError.message })
        throw lastError
      }

      // 指数退避延迟
      const delay = Math.min(
        RETRY_CONFIG.BASE_DELAY_MS * Math.pow(2, attempt - 1),
        RETRY_CONFIG.MAX_DELAY_MS
      )
      logger.debug(`${operationName} attempt ${attempt} failed, retrying in ${delay}ms`, {
        error: lastError.message,
        nextAttempt: attempt + 1
      })
      await new Promise(resolve => setTimeout(resolve, delay))
    }
  }

  throw lastError
}

/** Telegram 流式消息控制器 - 支持逐字效果和多消息 */
class TelegramStreamingController implements StreamingController {
  private bot: Bot
  private chatId: string
  private messageIds: number[] = [] // 支持多消息
  private currentText: string = ''
  private updateInterval: number = 150 // 150ms 更新一次，更流畅
  private lastUpdateTime: number = 0
  private pendingText: string = ''
  private updateTimer?: NodeJS.Timeout
  private parseMode?: 'Markdown' | 'HTML'
  private isEnded: boolean = false

  // 打字机效果配置
  private typewriterMode: boolean = true
  private charsPerUpdate: number = 5 // 每次更新增加 5 个字符

  private threadId?: number

  constructor(bot: Bot, chatId: string, parseMode?: 'Markdown' | 'HTML', threadId?: number) {
    this.bot = bot
    this.chatId = chatId
    this.parseMode = parseMode
    this.threadId = threadId
  }

  async init(): Promise<void> {
    try {
      const msg = await this.bot.api.sendMessage(this.chatId, '...', {
        parse_mode: this.parseMode,
        message_thread_id: this.threadId,
      })
      this.messageIds = [msg.message_id]
    } catch (error) {
      logger.error('Failed to init streaming message', { error: String(error), chatId: this.chatId })
      throw error
    }
  }

  async update(text: string): Promise<void> {
    if (this.isEnded || !text || text === this.pendingText) return

    this.pendingText = text

    // 检查是否需要立即更新
    const now = Date.now()
    if (now - this.lastUpdateTime >= this.updateInterval) {
      await this.flush()
    } else if (!this.updateTimer) {
      const delay = this.updateInterval - (now - this.lastUpdateTime)
      this.updateTimer = setTimeout(() => {
        this.flush().catch(() => {})
      }, delay)
    }
  }

  private async flush(): Promise<void> {
    if (this.isEnded || this.messageIds.length === 0) return

    // 清理定时器
    if (this.updateTimer) {
      clearTimeout(this.updateTimer)
      this.updateTimer = undefined
    }

    const now = Date.now()

    try {
      // 检查是否需要分割消息（超过长度限制）
      if (this.pendingText.length > TG_LIMITS.MAX_MESSAGE_LENGTH) {
        await this.splitAndSend()
      } else {
        // 打字机效果：逐步显示内容
        const displayText = this.getTypewriterText()
        await this.editLastMessage(displayText)
      }

      this.currentText = this.pendingText
      this.lastUpdateTime = now
    } catch (error) {
      const errStr = String(error)
      // 忽略 "message is not modified"
      if (errStr.includes('not modified')) {
        this.currentText = this.pendingText
        return
      }
      // 消息可能被删除，尝试发送新消息
      if (errStr.includes('message to edit not found')) {
        await this.sendNewMessage(this.pendingText)
        this.currentText = this.pendingText
        return
      }
      logger.debug('Edit message failed', { error: errStr })
    }
  }

  /** 获取打字机效果的显示文本 */
  private getTypewriterText(): string {
    // 暂时禁用打字机效果，直接显示完整内容
    // 打字机效果会导致多条消息时内容被截断
    return this.pendingText
  }

  /** 编辑最后一条消息 */
  private async editLastMessage(text: string): Promise<void> {
    const lastMsgId = this.messageIds[this.messageIds.length - 1]
    if (!lastMsgId) return

    // 如果文本太长，按 Markdown 安全位置截断
    let displayText = text
    if (displayText.length > TG_LIMITS.MAX_EDIT_LENGTH - 10) {
      const safeAt = this.parseMode
        ? findSafeSplit(displayText, TG_LIMITS.MAX_EDIT_LENGTH - 10)
        : TG_LIMITS.MAX_EDIT_LENGTH - 10
      displayText = displayText.slice(0, safeAt) + '…'
    }

    try {
      await this.bot.api.editMessageText(this.chatId, lastMsgId, displayText, {
        parse_mode: this.parseMode,
      })
    } catch (error) {
      const errStr = String(error)
      // Markdown 解析失败时，降级为纯文本
      if (errStr.includes("can't parse entities")) {
        logger.debug('Markdown parse failed in editMessageText, falling back to plain text')
        await this.bot.api.editMessageText(this.chatId, lastMsgId, displayText)
      } else {
        throw error
      }
    }
  }

  /** 分割长文本并发送多条消息 */
  private async splitAndSend(): Promise<void> {
    const chunks = this.splitText(this.pendingText)

    // 更新已有消息
    for (let i = 0; i < this.messageIds.length && i < chunks.length; i++) {
      try {
        await this.bot.api.editMessageText(this.chatId, this.messageIds[i], chunks[i], {
          parse_mode: this.parseMode,
        })
      } catch (error) {
        const errStr = String(error)
        // Markdown 解析失败时，降级为纯文本
        if (errStr.includes("can't parse entities")) {
          logger.debug('Markdown parse failed in splitAndSend, falling back to plain text')
          await this.bot.api.editMessageText(this.chatId, this.messageIds[i], chunks[i])
        } else {
          throw error
        }
      }
    }

    // 发送新消息
    for (let i = this.messageIds.length; i < chunks.length; i++) {
      const msg = await this.bot.api.sendMessage(this.chatId, chunks[i], {
        parse_mode: this.parseMode,
        message_thread_id: this.threadId,
      })
      this.messageIds.push(msg.message_id)
    }
  }

  /** 将文本分割成多个块（Markdown 模式下避免切到实体内部） */
  private splitText(text: string): string[] {
    const chunks: string[] = []
    let remaining = text
    const useMarkdownSafe = !!this.parseMode

    while (remaining.length > 0) {
      if (remaining.length <= TG_LIMITS.MAX_MESSAGE_LENGTH) {
        chunks.push(remaining)
        break
      }

      let cutAt: number
      if (useMarkdownSafe) {
        cutAt = findSafeSplit(remaining, TG_LIMITS.MAX_MESSAGE_LENGTH)
      } else {
        cutAt = TG_LIMITS.MAX_MESSAGE_LENGTH
        const lastNewline = remaining.lastIndexOf('\n', cutAt)
        if (lastNewline > TG_LIMITS.MAX_MESSAGE_LENGTH * 0.8) cutAt = lastNewline
      }

      chunks.push(remaining.slice(0, cutAt))
      remaining = remaining.slice(cutAt)
    }

    return chunks
  }

  /** 发送新消息 */
  private async sendNewMessage(text: string): Promise<void> {
    const chunks = this.splitText(text)
    for (const chunk of chunks) {
      const msg = await this.bot.api.sendMessage(this.chatId, chunk, {
        parse_mode: this.parseMode,
        message_thread_id: this.threadId,
      })
      this.messageIds.push(msg.message_id)
    }
  }

  /** 发送独立消息（不加入 messageIds，不会被删除） */
  async sendMessage(text: string): Promise<void> {
    if (this.isEnded || !text) return
    const chunks = this.splitText(text)
    for (const chunk of chunks) {
      await this.bot.api.sendMessage(this.chatId, chunk, {
        parse_mode: this.parseMode,
        message_thread_id: this.threadId,
      })
    }
  }

  async end(): Promise<void> {
    if (this.isEnded) return
    this.isEnded = true

    // 清理定时器
    if (this.updateTimer) {
      clearTimeout(this.updateTimer)
      this.updateTimer = undefined
    }

    try {
      // 删除流式过程中的消息，然后发送最终结果
      if (this.pendingText) {
        // 先删除所有流式过程中的消息（避免消息跳动）
        for (const msgId of this.messageIds) {
          try {
            await this.bot.api.deleteMessage(this.chatId, msgId)
          } catch {
            // 忽略删除失败（可能消息已被删除或无权删除）
          }
        }
        // 清空 messageIds，避免重复删除
        this.messageIds = []

        // 然后发送最终结果（分段发送）
        const chunks = this.splitText(this.pendingText)
        for (const chunk of chunks) {
          try {
            await this.bot.api.sendMessage(this.chatId, chunk, {
              parse_mode: this.parseMode,
              message_thread_id: this.threadId,
            })
          } catch (error) {
            const errStr = String(error)
            // Markdown 解析失败时，降级为纯文本发送
            if (errStr.includes("can't parse entities")) {
              logger.debug('Markdown parse failed, falling back to plain text')
              await this.bot.api.sendMessage(this.chatId, chunk, {
                message_thread_id: this.threadId,
              })
            } else {
              throw error
            }
          }
        }
      }
    } catch (error) {
      logger.debug('End streaming failed', { error: String(error) })
    }
  }
}

/** Telegram 平台 */
export class TelegramPlatform implements Platform {
  readonly name = 'telegram'
  private bot: Bot
  private config: TelegramConfig
  private handler?: MessageHandler
  /** 已发送过 menuKeyboard 的 chatId 集合 */
  private menuSentChats = new Set<string>()
  /**
   * 媒体组（相册）聚合缓冲区：key = media_group_id
   * TG 把同一相册的多张图作为独立 update 推送，每张含相同 media_group_id；
   * 这里在 800ms 安静窗口内累积，再合并为单条 PlatformMessage 派发，
   * 避免下游"第一张抢锁、后续被拒"的问题。
   */
  private mediaGroups = new Map<string, {
    msg: PlatformMessage
    timer: ReturnType<typeof setTimeout>
  }>()
  private static readonly MEDIA_GROUP_WINDOW_MS = 800

  /** 解析复合 chatId（chatId 或 chatId:threadId） */
  private parseChatId(chatId: string): { chatId: string; threadId?: number } {
    const idx = chatId.indexOf(':')
    if (idx !== -1) {
      return { chatId: chatId.slice(0, idx), threadId: Number(chatId.slice(idx + 1)) }
    }
    return { chatId }
  }

  /**
   * 累积同一 media_group_id 的多个媒体消息，安静期到再合并派发。
   * 第一条消息建立 buffer（保留 caption / messageId / chatId），后续消息只追加 attachments，
   * 同时把 caption 拼到 content 末尾（TG 通常只在第一张挂 caption，但用户也可能逐张写）。
   */
  private bufferMediaGroup(groupId: string, msg: PlatformMessage): void {
    const existing = this.mediaGroups.get(groupId)
    if (!existing) {
      const timer = setTimeout(() => this.flushMediaGroup(groupId), TelegramPlatform.MEDIA_GROUP_WINDOW_MS)
      this.mediaGroups.set(groupId, { msg: { ...msg }, timer })
      return
    }
    clearTimeout(existing.timer)
    if (msg.attachments?.length) {
      existing.msg.attachments = [...(existing.msg.attachments || []), ...msg.attachments]
    }
    if (msg.content && msg.content.trim() && msg.content !== existing.msg.content) {
      existing.msg.content = existing.msg.content
        ? `${existing.msg.content}\n${msg.content}`
        : msg.content
    }
    existing.timer = setTimeout(() => this.flushMediaGroup(groupId), TelegramPlatform.MEDIA_GROUP_WINDOW_MS)
  }

  /** 派发已聚合的媒体组消息 */
  private flushMediaGroup(groupId: string): void {
    const buf = this.mediaGroups.get(groupId)
    if (!buf) return
    this.mediaGroups.delete(groupId)
    if (!this.handler) return
    logger.info('Telegram media group flushed', {
      groupId,
      attachments: buf.msg.attachments?.length || 0,
      hasCaption: !!buf.msg.content,
    })
    this.handler(buf.msg).catch((error) => {
      logger.error('Error in media group handler', { error: String(error) })
    })
  }

  constructor(config: TelegramConfig) {
    this.config = config

    // 仅使用配置文件中的 proxy，不读环境变量（避免影响 Claude API / 飞书）
    const botOptions = config.proxy
      ? {
          client: {
            baseFetchConfig: {
              agent: new HttpsProxyAgent(config.proxy),
              compress: true,
            },
          },
        }
      : {}

    this.bot = new Bot(config.token, botOptions)
    
    if (config.proxy) {
      logger.info('Telegram using proxy', { proxy: config.proxy.replace(/\/\/.*@/, '//***@') })
    }
    this.setupMiddleware()
  }

  /** 设置中间件 */
  private setupMiddleware(): void {
    // 处理所有文本消息
    this.bot.on('message:text', async (ctx: Context) => {
      try {
        if (!this.handler) return

        const msg = ctx.message
        if (!msg?.text) return

        // 过滤旧消息（只处理60秒内的消息）
        const msgDate = msg.date * 1000 // Telegram 时间戳是秒，转为毫秒
        const now = Date.now()
        const age = now - msgDate
        if (age > 60000) {
          logger.debug('Ignoring old message', { age: `${Math.floor(age / 1000)}s`, text: msg.text.slice(0, 30) })
          return
        }

        // 立即打印接收日志
        logger.info('Message received', {
          chatId: msg.chat.id,
          user: msg.from?.username || msg.from?.id,
          msg: msg.text?.slice(0, 50)
        })

        const platformMsg: PlatformMessage = {
          platform: this.name,
          chatId: String(msg.chat.id),
          userId: String(msg.from?.id || ''),
          content: menuButtonMap[msg.text] || msg.text,
          messageId: String(msg.message_id),
          replyTo: msg.reply_to_message ? String(msg.reply_to_message.message_id) : undefined,
        }

        // 论坛 topic 隔离：将 message_thread_id 编码进 chatId
        if (msg.message_thread_id !== undefined) {
          platformMsg.chatId = `${msg.chat.id}:${msg.message_thread_id}`
        }

        // 不 await handler，允许多条消息并发处理（不同 topic 不互相阻塞）
        this.handler(platformMsg).catch((error) => {
          logger.error('Error in message handler', { error: String(error), chatId: platformMsg.chatId })
        })
      } catch (error) {
        logger.error('Error handling Telegram message', { error: String(error) })
      }
    })

    // 处理图片消息
    this.bot.on('message:photo', async (ctx: Context) => {
      try {
        if (!this.handler) return
        const msg = ctx.message
        if (!msg?.photo?.length) return

        // 过滤旧消息
        const age = Date.now() - msg.date * 1000
        if (age > 60000) return

        logger.info('Photo received', { chatId: msg.chat.id, user: msg.from?.username || msg.from?.id, mediaGroupId: msg.media_group_id })

        // 取最大尺寸的图片
        const photo = msg.photo[msg.photo.length - 1]
        const attachment = await this.downloadFile(photo.file_id, 'photo.jpg', 'image/jpeg')
        if (!attachment) return

        const composedChatId = msg.message_thread_id !== undefined
          ? `${msg.chat.id}:${msg.message_thread_id}`
          : String(msg.chat.id)

        const platformMsg: PlatformMessage = {
          platform: this.name,
          chatId: composedChatId,
          userId: String(msg.from?.id || ''),
          content: msg.caption || '',
          messageId: String(msg.message_id),
          attachments: [attachment],
        }

        // 媒体组（相册）聚合：同一 media_group_id 的多张图合并为一条
        if (msg.media_group_id) {
          this.bufferMediaGroup(msg.media_group_id, platformMsg)
          return
        }

        this.handler(platformMsg).catch((error) => {
          logger.error('Error in photo handler', { error: String(error) })
        })
      } catch (error) {
        logger.error('Error handling Telegram photo', { error: String(error) })
      }
    })

    // 处理文档/文件消息
    this.bot.on('message:document', async (ctx: Context) => {
      try {
        if (!this.handler) return
        const msg = ctx.message
        if (!msg?.document) return

        const age = Date.now() - msg.date * 1000
        if (age > 60000) return

        logger.info('Document received', { chatId: msg.chat.id, fileName: msg.document.file_name })

        const doc = msg.document
        const fileName = doc.file_name || 'file'
        const mimeType = doc.mime_type || 'application/octet-stream'

        // 如果是图片类型的文档，标记为 image
        const isImage = mimeType.startsWith('image/')
        const attachment = await this.downloadFile(doc.file_id, fileName, mimeType)
        if (!attachment) return
        if (isImage) attachment.type = 'image'

        const composedChatId = msg.message_thread_id !== undefined
          ? `${msg.chat.id}:${msg.message_thread_id}`
          : String(msg.chat.id)

        const platformMsg: PlatformMessage = {
          platform: this.name,
          chatId: composedChatId,
          userId: String(msg.from?.id || ''),
          content: msg.caption || '',
          messageId: String(msg.message_id),
          attachments: [attachment],
        }

        // 媒体组（多文件）聚合
        if (msg.media_group_id) {
          this.bufferMediaGroup(msg.media_group_id, platformMsg)
          return
        }

        this.handler(platformMsg).catch((error) => {
          logger.error('Error in document handler', { error: String(error) })
        })
      } catch (error) {
        logger.error('Error handling Telegram document', { error: String(error) })
      }
    })

    // 处理回调查询（Inline Keyboard 按钮点击）
    this.bot.on('callback_query:data', async (ctx: Context) => {
      if (!this.handler || !ctx.callbackQuery) return

      const query = ctx.callbackQuery
      const data = query.data
      const msg = query.message

      if (!data || !msg) return

      // 构造平台消息，将回调数据作为内容
      const threadId = (msg as unknown as Record<string, unknown>).message_thread_id as number | undefined
      const composedChatId = threadId !== undefined ? `${msg.chat.id}:${threadId}` : String(msg.chat.id)
      const platformMsg: PlatformMessage = {
        platform: this.name,
        chatId: composedChatId,
        userId: String(query.from.id),
        content: `\[callback\]${data}`,
        messageId: String(msg.message_id),
        replyTo: undefined,
        isCallback: true,
      }

      try {
        // 先回答回调，移除加载状态
        await ctx.answerCallbackQuery()

        // 权限按钮特殊处理：编辑原消息显示结果
        if (data.startsWith('perm:')) {
          const parts = data.split(':')
          const action = parts[1]  // allow / deny / allowAll

          // 先执行回调处理
          await this.handler(platformMsg)

          // 编辑原消息显示结果
          let resultLabel = ''
          if (action === 'allow') {
            resultLabel = '✅ 已允许'
          } else if (action === 'deny') {
            resultLabel = '❌ 已拒绝'
          } else if (action === 'allowAll') {
            resultLabel = '✅ 本次会话自动允许'
          }

          const origText = 'text' in msg ? msg.text : '(权限请求)'
          try {
            await ctx.editMessageText(origText + '\n\n' + resultLabel, { reply_markup: undefined })
          } catch {
            // 忽略编辑失败
          }
          return
        }

        await this.handler(platformMsg)
      } catch (error) {
        logger.error('Error handling Telegram callback query', { error: String(error) })
      }
    })

    // 错误处理
    this.bot.catch((err: BotError<Context>) => {
      logger.error('Telegram bot error', { error: String(err) })
    })
  }

  /** 启动平台 */
  async start(handler: MessageHandler): Promise<void> {
    this.handler = handler

    // 先测试 API 连通性
    try {
      const me = await this.bot.api.getMe()
      logger.info('Telegram bot connected', { username: me.username, id: me.id, proxy: this.config.proxy || 'none' })
    } catch (error) {
      logger.error('Telegram API connection failed', { error: String(error), proxy: this.config.proxy || 'none' })
      throw error
    }

    // 注册 bot 命令菜单（私聊 + 群聊）
    try {
      const commands = menuCommands.flat().map(c => ({ command: c.command, description: c.desc }))
      await Promise.all([
        this.bot.api.setMyCommands(commands),
        this.bot.api.setMyCommands(commands, { scope: { type: 'all_group_chats' } }),
      ])
      logger.info('Telegram bot commands registered')
    } catch (error) {
      logger.warn('Failed to register bot commands', { error: String(error) })
    }

    // 启动 bot (long polling)
    this.bot.start({
      onStart: () => {
        logger.info('Telegram long polling started')
      },
    })
  }

  /** 构建 InlineKeyboard */
  private buildInlineKeyboard(rows?: InlineKeyboardRow[]): InlineKeyboard | undefined {
    if (!rows || rows.length === 0) return undefined

    const keyboard = new InlineKeyboard()
    for (const row of rows) {
      const buttons = row.map(btn => {
        if (btn.url) {
          return { text: btn.text, url: btn.url }
        }
        return { text: btn.text, callback_data: btn.callbackData || btn.text }
      })
      keyboard.row(...buttons)
    }
    return keyboard
  }

  /** 获取 reply_markup：仅私聊首次回复时附带 menuKeyboard，群聊不发送（避免引用消息遮挡） */
  private getReplyMarkup(chatId: string, inlineKb?: InlineKeyboard): InlineKeyboard | typeof menuKeyboard | undefined {
    if (inlineKb) return inlineKb
    // 群聊/超级群组 chatId 为负数，不发送 ReplyKeyboard
    if (chatId.startsWith('-')) return undefined
    if (!this.menuSentChats.has(chatId)) {
      this.menuSentChats.add(chatId)
      return menuKeyboard
    }
    return undefined
  }

  /** 设置/移除底部快捷键盘 */
  async setMenu(chatId: string, action: 'set' | 'remove'): Promise<void> {
    const { chatId: realChatId, threadId } = this.parseChatId(chatId)
    try {
      if (action === 'set') {
        this.menuSentChats.add(realChatId)
        await this.bot.api.sendMessage(realChatId, '✅ 快捷菜单已启用', {
          reply_markup: menuKeyboard,
          message_thread_id: threadId,
        })
      } else {
        this.menuSentChats.delete(realChatId)
        await this.bot.api.sendMessage(realChatId, '✅ 快捷菜单已移除', {
          reply_markup: { remove_keyboard: true },
          message_thread_id: threadId,
        })
      }
    } catch (error) {
      logger.error('Error setting menu', { chatId: realChatId, action, error: String(error) })
    }
  }

  /** 发送消息，返回 messageId */
  async send(chatId: string, text: string, options?: SendOptions): Promise<string> {
    const { chatId: realChatId, threadId } = this.parseChatId(chatId)

    // 预校验：若声明 Markdown 但实体不平衡，直接降级为 plain text，避免反复 try-fail
    let effectiveParseMode = options?.parseMode === 'text' ? undefined : options?.parseMode
    if (effectiveParseMode === 'Markdown' && !isMarkdownBalanced(text)) {
      logger.debug('Skip Markdown for unbalanced entities, sending as plain text', { chatId: realChatId })
      effectiveParseMode = undefined
    }

    try {
      return await withRetry(
        async () => {
          const inlineKb = this.buildInlineKeyboard(options?.inlineKeyboard)
          const result = await this.bot.api.sendMessage(realChatId, text, {
            parse_mode: effectiveParseMode,
            reply_to_message_id: options?.replyTo ? Number(options.replyTo) : undefined,
            reply_markup: this.getReplyMarkup(realChatId, inlineKb),
            message_thread_id: threadId,
          })
          return String(result.message_id)
        },
        RETRY_CONFIG.MAX_RETRIES,
        'sendMessage'
      )
    } catch (error) {
      const errStr = String(error)
      const isParseError = errStr.includes("can't parse entities")
      // 解析错误是已知的可降级情况，不需要 error 级日志
      if (isParseError) {
        logger.debug('Markdown parse failed in send, falling back to plain text', { chatId: realChatId })
      } else {
        logger.error('Error sending Telegram message after retries', { chatId: realChatId, error: errStr })
      }
      // 如果 Markdown 解析失败，尝试发送纯文本（最后一次尝试）
      if (effectiveParseMode === 'Markdown' || isParseError) {
        try {
          const inlineKb = this.buildInlineKeyboard(options?.inlineKeyboard)
          const result = await this.bot.api.sendMessage(realChatId, text, {
            parse_mode: undefined,
            reply_markup: this.getReplyMarkup(realChatId, inlineKb),
            message_thread_id: threadId,
          })
          return String(result.message_id)
        } catch {
          // 忽略
        }
      }
      return ''
    }
  }

  /** 发送可折叠消息（使用 Telegram 的 expandable blockquote），返回 messageId */
  async sendCollapsible(chatId: string, title: string, content: string, options?: SendOptions): Promise<string> {
    const { chatId: realChatId, threadId } = this.parseChatId(chatId)

    // 预先转义 title 和 content（纯文本格式，确保折叠功能正常）
    const escapedTitle = this.escapeHtml(title)
    let escapedContent = this.escapeHtml(content)

    // 计算 HTML 标签占用的固定长度
    // <b></b>\n<blockquote expandable></blockquote> = 7 + 1 + 36 = 44 字符
    const fixedOverhead = 44
    const maxLength = TG_LIMITS.MAX_MESSAGE_LENGTH - fixedOverhead - escapedTitle.length

    // 如果转义后的内容超长，截断它
    if (escapedContent.length > maxLength) {
      logger.debug('Collapsible content too long after escape, truncating', {
        originalLen: content.length,
        escapedLen: escapedContent.length,
        maxAllowed: maxLength
      })
      // 截断并添加省略号
      escapedContent = escapedContent.slice(0, maxLength - 3) + '...'
    }

    try {
      return await withRetry(
        async () => {
          // 使用 HTML 格式，包含可折叠引用块
          const htmlContent = `<b>${escapedTitle}</b>\n<blockquote expandable>${escapedContent}</blockquote>`
          const inlineKb = this.buildInlineKeyboard(options?.inlineKeyboard)
          logger.debug('Sending collapsible message', { chatId: realChatId, title, contentLength: content.length })
          const result = await this.bot.api.sendMessage(realChatId, htmlContent, {
            parse_mode: 'HTML',
            reply_to_message_id: options?.replyTo ? Number(options?.replyTo) : undefined,
            reply_markup: inlineKb,
            message_thread_id: threadId,
          })
          return String(result.message_id)
        },
        RETRY_CONFIG.MAX_RETRIES,
        'sendCollapsible'
      )
    } catch (error) {
      // tool/think 类型消息发送失败时不降级为纯文本，直接忽略
      logger.warn('Collapsible message failed after retries, skipping (tool/think message)', {
        chatId: realChatId,
        title,
        error: String(error)
      })
      return ''
    }
  }

  /** 删除消息（必须成功，多次重试） */
  async deleteMessage(chatId: string, messageId: string): Promise<void> {
    const { chatId: realChatId } = this.parseChatId(chatId)

    try {
      await withRetry(
        async () => {
          await this.bot.api.deleteMessage(realChatId, Number(messageId))
          logger.debug('Message deleted', { chatId: realChatId, messageId })
        },
        RETRY_CONFIG.DELETE_RETRIES, // 删除消息使用更多重试次数
        'deleteMessage'
      )
    } catch (error) {
      // 删除失败是严重问题，记录错误但不抛出（避免中断流程）
      logger.error('Failed to delete message after all retries', {
        chatId: realChatId,
        messageId,
        retries: RETRY_CONFIG.DELETE_RETRIES,
        error: String(error)
      })
    }
  }

  /** HTML 转义 */
  private escapeHtml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#x27;')
  }

  /** 发送帮助菜单（扁平版：所有分组一次性展示，无切换按钮） */
  async sendHelpMenu(chatId: string, _groupKey?: string, messageId?: string): Promise<void> {
    const { chatId: realChatId, threadId } = this.parseChatId(chatId)

    // 构建帮助文本：标题 + 各分组小标题 + 命令列表
    const sections = helpMenuGroups.map(group => {
      const list = group.items.map(item => `▸ \`${item.command}\` — ${item.desc}`).join('\n')
      return `*${group.title}*\n${list}`
    })
    const text = `*PTRS 帮助中心*\n\n${sections.join('\n\n')}`

    try {
      if (messageId) {
        await this.bot.api.editMessageText(realChatId, Number(messageId), text, {
          parse_mode: 'Markdown',
        })
      } else {
        await this.bot.api.sendMessage(realChatId, text, {
          parse_mode: 'Markdown',
          message_thread_id: threadId,
        })
      }
    } catch (error) {
      logger.error('Error sending help menu', { chatId: realChatId, error: String(error) })
      // 降级：去掉 markdown
      await this.send(chatId, text.replace(/[*`]/g, ''))
    }
  }

  /** 编辑已有消息 */
  async editMessage(chatId: string, messageId: string, text: string, options?: SendOptions): Promise<void> {
    const { chatId: realChatId } = this.parseChatId(chatId)
    try {
      const keyboard = this.buildInlineKeyboard(options?.inlineKeyboard)
      await this.bot.api.editMessageText(realChatId, Number(messageId), text, {
        parse_mode: options?.parseMode === 'text' ? undefined : options?.parseMode,
        reply_markup: keyboard,
      })
    } catch (error) {
      const errStr = String(error)
      // "not modified" 是正常情况（内容未变化），静默忽略
      if (errStr.includes('not modified') || errStr.includes('Bad Request: message is not modified')) {
        return
      }
      // HTML/Markdown 解析失败时，降级为纯文本重试一次
      if ((options?.parseMode === 'HTML' || options?.parseMode === 'Markdown') && errStr.includes("can't parse entities")) {
        try {
          await this.bot.api.editMessageText(realChatId, Number(messageId), text, {
            parse_mode: undefined,
          })
        } catch (fallbackError) {
          const fallbackErrStr = String(fallbackError)
          // 降级后仍可能是 "not modified"，同样忽略
          if (fallbackErrStr.includes('not modified') || fallbackErrStr.includes('Bad Request: message is not modified')) {
            return
          }
          logger.error('Error editing Telegram message (fallback)', { chatId: realChatId, messageId, error: fallbackErrStr })
        }
        return
      }
      // 其他错误（网络问题等），使用 withRetry 重试
      try {
        await withRetry(
          async () => {
            const keyboard = this.buildInlineKeyboard(options?.inlineKeyboard)
            await this.bot.api.editMessageText(realChatId, Number(messageId), text, {
              parse_mode: options?.parseMode === 'text' ? undefined : options?.parseMode,
              reply_markup: keyboard,
            })
          },
          RETRY_CONFIG.MAX_RETRIES,
          'editMessageText'
        )
      } catch (retryError) {
        const retryErrStr = String(retryError)
        // 重试后仍可能是 "not modified"，忽略
        if (retryErrStr.includes('not modified') || retryErrStr.includes('Bad Request: message is not modified')) {
          return
        }
        logger.error('Error editing Telegram message after retries', { chatId: realChatId, messageId, error: retryErrStr })
      }
    }
  }

  /** 开始流式发送消息 */
  async sendStreaming(chatId: string, options?: SendOptions): Promise<StreamingController> {
    const { chatId: realChatId, threadId } = this.parseChatId(chatId)
    try {
      const parseMode = options?.parseMode === 'text' ? undefined : options?.parseMode
      const controller = new TelegramStreamingController(this.bot, realChatId, parseMode, threadId)
      await controller.init()
      return controller
    } catch (error) {
      logger.error('Failed to start streaming', { error: String(error), chatId: realChatId })
      throw error
    }
  }

  /** 对消息添加表情反应 */
  async react(chatId: string, messageId: string, emoji: string): Promise<string> {
    const { chatId: realChatId } = this.parseChatId(chatId)
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await this.bot.api.setMessageReaction(realChatId, Number(messageId), [{ type: 'emoji', emoji }] as any)
      return 'ok' // 返回标识表示成功
    } catch (error) {
      logger.error('Error reacting to Telegram message', { chatId: realChatId, messageId, error: String(error) })
      return ''
    }
  }

  /** 移除表情反应 */
  async unreact(chatId: string, messageId: string): Promise<void> {
    const { chatId: realChatId } = this.parseChatId(chatId)
    try {
      await this.bot.api.setMessageReaction(realChatId, Number(messageId), [])
    } catch (error) {
      logger.error('Error removing reaction from Telegram message', { chatId: realChatId, messageId, error: String(error) })
    }
  }

  /** 发送"正在输入"状态 */
  async indicateTyping(chatId: string): Promise<void> {
    const { chatId: realChatId, threadId } = this.parseChatId(chatId)
    try {
      await this.bot.api.sendChatAction(realChatId, 'typing', {
        message_thread_id: threadId,
      })
    } catch (error) {
      logger.debug('Typing indicator failed', { chatId: realChatId, error: String(error) })
    }
  }

  /** 注册动态命令到 Telegram / 菜单（内置命令 + skills + MCP） */
  async registerDynamicCommands(extra: Array<{ command: string; description: string }>): Promise<void> {
    try {
      // 内置命令优先
      const builtinCmds = menuCommands.flat().map(c => ({ command: c.command, description: c.desc }))
      const builtinSet = new Set(builtinCmds.map(c => c.command))
      // 追加动态命令（去重、Telegram 命令名只允许小写字母数字和下划线，最长 32 字符）
      const dynamicCmds = extra
        .filter(c => !builtinSet.has(c.command))
        .map(c => ({
          command: c.command.toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 32),
          description: c.description.slice(0, 256),
        }))
        .filter(c => c.command && !builtinSet.has(c.command))
      const allCmds = [...builtinCmds, ...dynamicCmds]
      // Telegram 限制最多 100 个命令
      const cmds = allCmds.slice(0, 100)
      await Promise.all([
        this.bot.api.setMyCommands(cmds),
        this.bot.api.setMyCommands(cmds, { scope: { type: 'all_group_chats' } }),
      ])
      logger.info('Telegram bot commands updated', { builtin: builtinCmds.length, dynamic: dynamicCmds.length })
    } catch (error) {
      logger.warn('Failed to update bot commands', { error: String(error) })
    }
  }

  /** 下载 Telegram 文件并转为 Attachment */
  private async downloadFile(fileId: string, fileName: string, mimeType: string): Promise<Attachment | null> {
    try {
      const file = await this.bot.api.getFile(fileId)
      if (!file.file_path) {
        logger.warn('File path not available', { fileId })
        return null
      }

      // 构建下载 URL
      const url = `https://api.telegram.org/file/bot${this.config.token}/${file.file_path}`

      // 注意：Node 原生 fetch（undici）不识别 `agent` 字段，必须用 `dispatcher`
      const fetchOptions: RequestInit & { dispatcher?: ProxyAgent } = {
        signal: AbortSignal.timeout(60_000),
      }
      if (this.config.proxy) {
        fetchOptions.dispatcher = new ProxyAgent(this.config.proxy)
      }

      const response = await fetch(url, fetchOptions)
      if (!response.ok) {
        logger.error('Failed to download file', { fileId, status: response.status })
        return null
      }

      const buffer = Buffer.from(await response.arrayBuffer())
      const base64 = buffer.toString('base64')

      const isImage = mimeType.startsWith('image/')
      return {
        type: isImage ? 'image' : 'file',
        name: fileName,
        mimeType,
        data: base64,
      }
    } catch (error) {
      const err = error as Error & { cause?: unknown }
      logger.error('Error downloading Telegram file', {
        fileId,
        error: String(err),
        cause: err.cause ? String(err.cause) : undefined,
      })
      return null
    }
  }

  /** 发送图片 */
  async sendImage(chatId: string, imageData: Buffer, caption?: string, filename?: string): Promise<void> {
    const { chatId: realChatId, threadId } = this.parseChatId(chatId)
    try {
      await this.bot.api.sendPhoto(realChatId, new InputFile(imageData, filename || 'image.png'), {
        caption,
        message_thread_id: threadId,
      })
    } catch (error) {
      logger.error('Error sending Telegram photo', { chatId: realChatId, error: String(error) })
    }
  }

  /** 发送文件 */
  async sendFile(chatId: string, fileData: Buffer, filename: string, caption?: string): Promise<void> {
    const { chatId: realChatId, threadId } = this.parseChatId(chatId)
    try {
      await this.bot.api.sendDocument(realChatId, new InputFile(fileData, filename), {
        caption,
        message_thread_id: threadId,
      })
    } catch (error) {
      logger.error('Error sending Telegram document', { chatId: realChatId, error: String(error) })
    }
  }

  /** 停止平台 */
  async stop(): Promise<void> {
    logger.info('Telegram bot stopping...')
    await this.bot.stop()
  }
}
