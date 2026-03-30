// 飞书平台实现

import * as lark from '@larksuiteoapi/node-sdk'
import type { Platform, PlatformMessage, MessageHandler, SendOptions, FeishuConfig } from '../core/types.js'

/** 飞书平台 */
export class FeishuPlatform implements Platform {
  readonly name = 'feishu'
  private config: FeishuConfig
  private client: lark.Client
  private wsClient?: lark.WSClient
  private handler?: MessageHandler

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
    console.log('[Feishu] WebSocket connected')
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

      // 解析消息内容
      const content = this.parseContent(message.content || '', message.message_type)

      if (!content) return

      const platformMsg: PlatformMessage = {
        platform: this.name,
        chatId: message.chat_id || '',
        userId: msgData.sender?.sender_id?.open_id || '',
        content,
        messageId: message.message_id,
      }

      await this.handler(platformMsg)
    } catch (error) {
      console.error('Error handling feishu message:', error)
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
      console.error('Error sending feishu message:', error)
    }
  }

  /** 停止平台 */
  async stop(): Promise<void> {
    // WSClient 没有 stop 方法，连接会在进程退出时自动关闭
    console.log('[Feishu] Disconnected')
  }
}
