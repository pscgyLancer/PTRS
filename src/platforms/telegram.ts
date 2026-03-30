// Telegram 平台实现

import { Bot, Context, BotError } from 'grammy'
import type { Platform, PlatformMessage, MessageHandler, SendOptions, TelegramConfig } from '../core/types.js'
import { logger } from '../utils/logger.js'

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

  /** 发送消息 */
  async send(chatId: string, text: string, options?: SendOptions): Promise<void> {
    try {
      await this.bot.api.sendMessage(chatId, text, {
        parse_mode: options?.parseMode === 'text' ? undefined : options?.parseMode,
        reply_to_message_id: options?.replyTo ? Number(options.replyTo) : undefined,
      })
    } catch (error) {
      logger.error('Error sending Telegram message', { chatId, error: String(error) })
      // 如果 Markdown 解析失败，尝试发送纯文本
      if (options?.parseMode === 'Markdown') {
        try {
          await this.bot.api.sendMessage(chatId, text, { parse_mode: undefined })
        } catch {
          // 忽略
        }
      }
    }
  }

  /** 对消息添加表情反应 */
  async react(chatId: string, messageId: string, emoji: string): Promise<void> {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await this.bot.api.setMessageReaction(chatId, Number(messageId), [{ type: 'emoji', emoji }] as any)
    } catch (error) {
      logger.error('Error reacting to Telegram message', { chatId, messageId, error: String(error) })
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
