// 飞书平台实现

import * as lark from '@larksuiteoapi/node-sdk'
import type { Platform, PlatformMessage, MessageHandler, SendOptions, FeishuConfig } from '../core/types.js'
import { logger } from '../utils/logger.js'

/** 飞书平台 */
export class FeishuPlatform implements Platform {
  readonly name = 'feishu'
  private config: FeishuConfig
  private client: lark.Client
  private wsClient?: lark.WSClient
  private handler?: MessageHandler
  private processedMsgIds = new Set<string>()

  constructor(config: FeishuConfig) {
    this.config = config
    this.client = new lark.Client({
      appId: config.appId,
      appSecret: config.appSecret,
      appType: lark.AppType.SelfBuild,
      domain: lark.Domain.Feishu,
    })
  }

  /** 启动平台 */
  async start(handler: MessageHandler): Promise<void> {
    this.handler = handler

    // 使用 WebSocket 长连接模式（无需公网 IP）
    this.wsClient = new lark.WSClient({
      appId: this.config.appId,
      appSecret: this.config.appSecret,
      domain: lark.Domain.Feishu,
    })

    // 创建事件分发器
    const eventDispatcher = new lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (data) => {
        await this.handleMessage(data)
        return {}
      },
    })

    // 启动 WebSocket 连接
    await this.wsClient.start({ eventDispatcher })
    logger.info('Feishu WebSocket connected', { appId: this.config.appId })
  }

  /** 处理消息 */
  private async handleMessage(data: unknown): Promise<void> {
    if (!this.handler) return

    try {
      const msgData = data as {
        message?: {
          message_id?: string
          chat_id?: string
          content?: string
          message_type?: string
        }
        sender?: {
          sender_id?: {
            open_id?: string
          }
        }
      }

      const message = msgData.message
      if (!message) return

      // 消息去重（飞书 WebSocket 可能重复投递同一事件）
      const msgId = message.message_id
      if (msgId) {
        if (this.processedMsgIds.has(msgId)) {
          logger.debug('Duplicate message ignored', { messageId: msgId })
          return
        }
        this.processedMsgIds.add(msgId)
        // 防止 Set 无限增长，保留最近 500 条
        if (this.processedMsgIds.size > 500) {
          const first = this.processedMsgIds.values().next().value
          if (first) this.processedMsgIds.delete(first)
        }
      }

      // 解析消息内容
      const content = this.parseContent(message.content || '', message.message_type)

      if (!content) return

      // 立即打印接收日志
      logger.info('Message received', {
        chatId: message.chat_id,
        user: msgData.sender?.sender_id?.open_id,
        msg: content.slice(0, 50)
      })

      const platformMsg: PlatformMessage = {
        platform: this.name,
        chatId: message.chat_id || '',
        userId: msgData.sender?.sender_id?.open_id || '',
        content,
        messageId: message.message_id,
      }

      await this.handler(platformMsg)
    } catch (error) {
      logger.error('Error handling Feishu message', { error: String(error) })
    }
  }

  /** 解析消息内容 */
  private parseContent(content: string, messageType?: string): string {
    if (messageType !== 'text' && messageType !== 'post') {
      return ''
    }

    try {
      const parsed = JSON.parse(content)

      // 文本消息
      if (typeof parsed.text === 'string') {
        return parsed.text
      }

      // 富文本消息
      if (Array.isArray(parsed.content)) {
        return parsed.content
          .flat()
          .filter((block: { text?: string }) => block?.text)
          .map((block: { text?: string }) => block.text)
          .join('')
      }
    } catch {
      // 如果不是 JSON，直接返回原文
      return content
    }

    return ''
  }

  /** 发送消息 */
  async send(chatId: string, text: string, _options?: SendOptions): Promise<void> {
    try {
      await this.client.im.message.create({
        params: {
          receive_id_type: 'chat_id',
        },
        data: {
          receive_id: chatId,
          msg_type: 'text',
          content: JSON.stringify({ text }),
        },
      })
    } catch (error) {
      logger.error('Error sending Feishu message', { chatId, error: String(error) })
    }
  }

  /** 对消息添加表情反应，返回 reaction_id */
  async react(_chatId: string, messageId: string, emoji: string): Promise<string | void> {
    try {
      const res = await this.client.im.messageReaction.create({
        path: {
          message_id: messageId,
        },
        data: {
          reaction_type: {
            emoji_type: emoji,
          },
        },
      })
      return res.data?.reaction_id
    } catch (error) {
      logger.error('Error reacting to Feishu message', { messageId, error: String(error) })
    }
  }

  /** 移除表情反应 */
  async unreact(_chatId: string, messageId: string, reactionId?: string): Promise<void> {
    if (!reactionId) return
    try {
      await this.client.im.messageReaction.delete({
        path: {
          message_id: messageId,
          reaction_id: reactionId,
        },
      })
    } catch (error) {
      logger.error('Error removing reaction from Feishu message', { messageId, reactionId, error: String(error) })
    }
  }

  /** 停止平台 */
  async stop(): Promise<void> {
    logger.info('Feishu disconnected')
  }

  /** 飞书不支持"正在输入"状态，此方法为空实现 */
  async indicateTyping(_chatId: string): Promise<void> {
    // 飞书暂无此功能
  }
}
