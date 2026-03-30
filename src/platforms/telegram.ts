// Telegram 平台实现

import { Bot, Context, BotError, InlineKeyboard } from 'grammy'
import type { Platform, PlatformMessage, MessageHandler, SendOptions, TelegramConfig, StreamingController, InlineKeyboardRow } from '../core/types.js'
import { logger } from '../utils/logger.js'

/** Telegram 流式消息控制器 */
class TelegramStreamingController implements StreamingController {
  private bot: Bot
  private chatId: string
  private messageId?: number
  private currentText: string = ''
  private updateInterval: number = 1000 // 最少 1 秒更新一次
  private lastUpdateTime: number = 0
  private pendingText: string = ''
  private updateTimer?: NodeJS.Timeout
  private parseMode?: 'Markdown' | 'HTML'

  constructor(bot: Bot, chatId: string, parseMode?: 'Markdown' | 'HTML') {
    this.bot = bot
    this.chatId = chatId
    this.parseMode = parseMode
  }

  async init(): Promise<void> {
    const msg = await this.bot.api.sendMessage(this.chatId, '⏳ 思考中...', {
      parse_mode: this.parseMode,
    })
    this.messageId = msg.message_id
  }

  async update(text: string): Promise<void> {
    this.pendingText = text

    // 检查是否需要立即更新
    const now = Date.now()
    if (now - this.lastUpdateTime >= this.updateInterval) {
      await this.flush()
    } else if (!this.updateTimer) {
      // 设置延迟更新
      this.updateTimer = setTimeout(() => {
        this.flush().catch(() => {})
      }, this.updateInterval - (now - this.lastUpdateTime))
    }
  }

  private async flush(): Promise<void> {
    if (!this.messageId || this.pendingText === this.currentText) return

    // 清理定时器
    if (this.updateTimer) {
      clearTimeout(this.updateTimer)
      this.updateTimer = undefined
    }

    try {
      await this.bot.api.editMessageText(this.chatId, this.messageId, this.pendingText, {
        parse_mode: this.parseMode,
      })
      this.currentText = this.pendingText
      this.lastUpdateTime = Date.now()
    } catch (error) {
      // 忽略编辑失败的错误（如消息未改变）
      logger.debug('Edit message failed', { error: String(error) })
    }
  }

  async end(): Promise<void> {
    // 确保最后的更新被应用
    if (this.updateTimer) {
      clearTimeout(this.updateTimer)
    }
    await this.flush()
  }
}

/** Telegram 平台 */
export class TelegramPlatform implements Platform {
  readonly name = 'telegram'
  private bot: Bot
  private config: TelegramConfig
  private handler?: MessageHandler

  constructor(config: TelegramConfig) {
    this.config = config
    this.bot = new Bot(config.token)
    this.setupMiddleware()
  }

  /** 设置中间件 */
  private setupMiddleware(): void {
    // 处理所有文本消息
    this.bot.on('message:text', async (ctx: Context) => {
      if (!this.handler) return

      const msg = ctx.message
      if (!msg?.text) return

      const platformMsg: PlatformMessage = {
        platform: this.name,
        chatId: String(msg.chat.id),
        userId: String(msg.from?.id || ''),
        content: msg.text,
        messageId: String(msg.message_id),
        replyTo: msg.reply_to_message ? String(msg.reply_to_message.message_id) : undefined,
      }

      try {
        await this.handler(platformMsg)
      } catch (error) {
        logger.error('Error handling Telegram message', { error: String(error) })
        await ctx.reply('处理消息时发生错误')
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
      const platformMsg: PlatformMessage = {
        platform: this.name,
        chatId: String(msg.chat.id),
        userId: String(query.from.id),
        content: `\[callback\]${data}`,
        messageId: String(msg.message_id),
        replyTo: undefined,
      }

      try {
        // 先回答回调，移除加载状态
        await ctx.answerCallbackQuery()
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

    // 启动 bot (long polling)
    await this.bot.start()

    // 获取 bot 信息
    const me = await this.bot.api.getMe()
    logger.info('Telegram bot started', { username: me.username, id: me.id })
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

  /** 发送消息 */
  async send(chatId: string, text: string, options?: SendOptions): Promise<void> {
    try {
      const keyboard = this.buildInlineKeyboard(options?.inlineKeyboard)
      await this.bot.api.sendMessage(chatId, text, {
        parse_mode: options?.parseMode === 'text' ? undefined : options?.parseMode,
        reply_to_message_id: options?.replyTo ? Number(options.replyTo) : undefined,
        reply_markup: keyboard,
      })
    } catch (error) {
      logger.error('Error sending Telegram message', { chatId, error: String(error) })
      // 如果 Markdown 解析失败，尝试发送纯文本
      if (options?.parseMode === 'Markdown') {
        try {
          const keyboard = this.buildInlineKeyboard(options?.inlineKeyboard)
          await this.bot.api.sendMessage(chatId, text, {
            parse_mode: undefined,
            reply_markup: keyboard,
          })
        } catch {
          // 忽略
        }
      }
    }
  }

  /** 开始流式发送消息 */
  async sendStreaming(chatId: string, options?: SendOptions): Promise<StreamingController> {
    const parseMode = options?.parseMode === 'text' ? undefined : options?.parseMode
    const controller = new TelegramStreamingController(this.bot, chatId, parseMode)
    await controller.init()
    return controller
  }

  /** 对消息添加表情反应 */
  async react(chatId: string, messageId: string, emoji: string): Promise<string> {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await this.bot.api.setMessageReaction(chatId, Number(messageId), [{ type: 'emoji', emoji }] as any)
      return 'ok' // 返回标识表示成功
    } catch (error) {
      logger.error('Error reacting to Telegram message', { chatId, messageId, error: String(error) })
      return ''
    }
  }

  /** 移除表情反应 */
  async unreact(chatId: string, messageId: string): Promise<void> {
    try {
      await this.bot.api.setMessageReaction(chatId, Number(messageId), [])
    } catch (error) {
      logger.error('Error removing reaction from Telegram message', { chatId, messageId, error: String(error) })
    }
  }

  /** 发送"正在输入"状态 */
  async indicateTyping(chatId: string): Promise<void> {
    try {
      await this.bot.api.sendChatAction(chatId, 'typing')
    } catch (error) {
      logger.error('Error sending typing indicator', { chatId, error: String(error) })
    }
  }

  /** 停止平台 */
  async stop(): Promise<void> {
    await this.bot.stop()
    logger.info('Telegram bot stopped')
  }
}
