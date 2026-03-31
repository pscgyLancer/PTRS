// 飞书平台实现

import * as lark from '@larksuiteoapi/node-sdk'
import type { Platform, PlatformMessage, MessageHandler, SendOptions, FeishuConfig, StreamingController, InlineKeyboardRow } from '../core/types.js'
import { logger } from '../utils/logger.js'

// ============== 帮助卡片类型定义 ==============

interface HelpCardItem {
  command: string
  desc: string
  action: string
}

interface HelpCardGroup {
  key: string
  title: string
  items: HelpCardItem[]
}

const helpGroups: HelpCardGroup[] = [
  {
    key: 'session',
    title: '💬 会话管理',
    items: [
      { command: '/new', desc: '创建新会话', action: 'cmd:/new' },
      { command: '/sessions', desc: '列出活跃会话', action: 'cmd:/sessions' },
      { command: '/clear', desc: '清除当前会话', action: 'cmd:/clear' },
      { command: '/stop', desc: '停止对话', action: 'cmd:/stop' },
    ],
  },
  {
    key: 'config',
    title: '⚙️ 配置设置',
    items: [
      { command: '/mode', desc: '设置权限模式', action: 'cmd:/mode' },
      { command: '/model', desc: '设置模型', action: 'cmd:/model' },
      { command: '/dir', desc: '切换工作目录', action: 'cmd:/dir' },
    ],
  },
  {
    key: 'info',
    title: '📊 信息查看',
    items: [
      { command: '/status', desc: '查看当前状态', action: 'cmd:/status' },
      { command: '/usage', desc: '查看使用统计', action: 'cmd:/usage' },
      { command: '/skills', desc: '列出可用技能', action: 'cmd:/skills' },
      { command: '/help', desc: '显示此帮助', action: 'cmd:/help' },
    ],
  },
]

const defaultGroupKey = 'session'

/** 构建飞书帮助卡片对象（用于回调响应） */
function buildHelpCardMap(groupKey: string = defaultGroupKey, sessionKey?: string): Record<string, unknown> {
  const normalizedKey = groupKey.toLowerCase().trim()
  const currentGroup = helpGroups.find(g => g.key === normalizedKey) || helpGroups[0]

  const elements: Record<string, unknown>[] = []

  // 1. 构建分组标签按钮行（使用 column_set 实现等宽布局）
  const tabColumns = helpGroups.map(group => {
    const isActive = group.key === currentGroup.key
    return {
      tag: 'column',
      width: 'weighted',
      weight: 1,
      vertical_align: 'center',
      horizontal_align: 'center',
      elements: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: group.title },
          type: isActive ? 'primary' : 'default',
          value: {
            action: `nav:/help ${group.key}`,
            ...(sessionKey ? { session_key: sessionKey } : {}),
          },
        },
      ],
    }
  })

  elements.push({
    tag: 'column_set',
    flex_mode: 'none',
    columns: tabColumns,
  })

  // 2. 添加分隔线
  elements.push({ tag: 'hr' })

  // 3. 构建命令列表（使用 column_set 实现左文字右按钮布局）
  for (const item of currentGroup.items) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      columns: [
        {
          tag: 'column',
          width: 'weighted',
          weight: 5,
          vertical_align: 'center',
          elements: [
            {
              tag: 'markdown',
              content: `**${item.command}**  ${item.desc}`,
            },
          ],
        },
        {
          tag: 'column',
          width: 'auto',
          vertical_align: 'center',
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '▶ 执行' },
              type: 'primary',
              value: {
                action: item.action,
                ...(sessionKey ? { session_key: sessionKey } : {}),
              },
            },
          ],
        },
      ],
    })
  }

  // 4. 添加提示
  elements.push({
    tag: 'markdown',
    content: '> 💡 提示：点击按钮执行操作，切换标签查看更多命令',
  })

  return {
    schema: '2.0',
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: '🤖 AI-IM Bridge 帮助中心' },
      template: 'blue',
    },
    body: {
      elements,
    },
  }
}

/** 构建飞书帮助卡片 JSON（用于发送消息） */
function buildHelpCard(groupKey: string = defaultGroupKey, sessionKey?: string): string {
  return JSON.stringify(buildHelpCardMap(groupKey, sessionKey))
}

/** 将 inlineKeyboard 转为飞书卡片 column_set 元素（Schema V2 不支持 action 标签） */
function buildActions(keyboard: InlineKeyboardRow[], sessionKey?: string): Record<string, unknown>[] {
  return keyboard.map(row => {
    const columns = row.map(btn => ({
      tag: 'column',
      width: 'weighted',
      weight: 1,
      vertical_align: 'center',
      horizontal_align: 'center',
      elements: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: btn.text },
          type: 'default',
          value: {
            action: `cmd:${btn.callbackData || btn.text}`,
            ...(sessionKey ? { session_key: sessionKey } : {}),
          },
        },
      ],
    }))
    return {
      tag: 'column_set',
      flex_mode: 'none',
      columns,
    }
  })
}

/** 构建飞书卡片 JSON */
function buildCard(markdown: string, keyboard?: InlineKeyboardRow[], sessionKey?: string): string {
  const elements: Record<string, unknown>[] = [{ tag: 'markdown', content: markdown }]
  if (keyboard?.length) {
    elements.push(...buildActions(keyboard, sessionKey))
  }
  return JSON.stringify({
    schema: '2.0',
    config: { wide_screen_mode: true },
    body: {
      elements,
    },
  })
}

/** 飞书流式消息控制器 - 通过卡片 + patch 实现 */
class FeishuStreamingController implements StreamingController {
  private client: lark.Client
  private chatId: string
  private messageId?: string
  private currentText = ''
  private pendingText = ''
  private toolNames: string[] = []
  private updateTimer?: NodeJS.Timeout
  private isEnded = false
  private lastUpdateTime = 0
  private readonly updateInterval = 200 // 200ms，飞书限制 5 QPS

  constructor(client: lark.Client, chatId: string) {
    this.client = client
    this.chatId = chatId
  }

  async init(): Promise<void> {
    try {
      const sessionKey = `feishu:${this.chatId}`
      const res = await this.client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: this.chatId,
          msg_type: 'interactive',
          content: buildCard('...', undefined, sessionKey),
        },
      })
      this.messageId = res.data?.message_id
    } catch (error) {
      logger.error('Failed to init feishu streaming', { error: String(error), chatId: this.chatId })
      throw error
    }
  }

  async update(text: string): Promise<void> {
    if (this.isEnded || !text || text === this.pendingText) return
    this.pendingText = text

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

  /** 追加工具使用通知 */
  async appendToolUse(toolName: string): Promise<void> {
    if (this.isEnded) return
    this.toolNames.push(toolName)
    // 触发一次 flush 以更新卡片
    const now = Date.now()
    if (now - this.lastUpdateTime >= this.updateInterval) {
      await this.flush()
    }
  }

  /** 构建包含工具通知的卡片内容 */
  private buildContent(): string {
    let markdown = this.pendingText || '...'
    if (this.toolNames.length > 0) {
      const toolLine = this.toolNames.map(t => `\`${t}\``).join(' → ')
      markdown = `🔧 ${toolLine}\n\n---\n\n${markdown}`
    }
    const sessionKey = `feishu:${this.chatId}`
    return buildCard(markdown, undefined, sessionKey)
  }

  private async flush(): Promise<void> {
    if (this.isEnded || !this.messageId) return

    if (this.updateTimer) {
      clearTimeout(this.updateTimer)
      this.updateTimer = undefined
    }

    try {
      await this.client.im.message.patch({
        path: { message_id: this.messageId },
        data: { content: this.buildContent() },
      })
      this.currentText = this.pendingText
      this.lastUpdateTime = Date.now()
    } catch (error) {
      const errStr = String(error)
      if (errStr.includes('not modified')) {
        this.currentText = this.pendingText
        return
      }
      logger.debug('Feishu patch failed', { error: errStr })
    }
  }

  async end(): Promise<void> {
    if (this.isEnded) return
    this.isEnded = true

    if (this.updateTimer) {
      clearTimeout(this.updateTimer)
      this.updateTimer = undefined
    }

    if (this.pendingText !== this.currentText || this.toolNames.length > 0) {
      await this.flush()
    }
  }
}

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
      'card.action.trigger': async (data: unknown) => {
        return await this.handleCardAction(data)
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

  /** 处理卡片按钮回调 */
  private async handleCardAction(data: unknown): Promise<Record<string, unknown> | undefined> {
    if (!this.handler) return undefined

    // 打印原始数据用于调试
    logger.debug('Card action raw data', { data: JSON.stringify(data, null, 2) })

    try {
      // 飞书卡片回调结构 - 扁平结构，不在 event 下
      const raw = data as Record<string, unknown>
      const contextData = raw?.context as Record<string, unknown> | undefined
      const operatorData = raw?.operator as Record<string, unknown> | undefined
      const actionData = raw?.action as Record<string, unknown> | undefined

      // 从 context 获取 chatId
      let chatId = contextData?.open_chat_id as string || ''

      // 从 operator 获取 userId
      let userId = operatorData?.open_id as string || ''

      // 从 action.value 获取 action 和 sessionKey
      const actionValue = actionData?.value as Record<string, string> | undefined
      const actionStr = actionValue?.action || ''
      const sessionKey = actionValue?.session_key || ''

      if (!actionStr) {
        logger.warn('Card action missing action value', { data: JSON.stringify(data) })
        return undefined
      }

      // 如果 chatId 为空，使用 userId（私聊场景）
      if (!chatId) {
        chatId = userId
      }

      logger.info('Card action', { chatId, userId, action: actionStr, sessionKey })

      // 处理导航命令 (nav:)
      if (actionStr.startsWith('nav:')) {
        const navCommand = actionStr.slice(4) // 去掉 "nav:" 前缀
        logger.info('Card navigation', { chatId, userId, command: navCommand })

        // 导航到指定的帮助分组 - 返回新卡片内容
        if (navCommand.startsWith('/help')) {
          const groupKey = navCommand.replace('/help', '').trim()
          return {
            toast: { type: 'info', content: '已切换分组' },
            card: {
              type: 'raw',
              data: buildHelpCardMap(groupKey || undefined, sessionKey),
            },
          }
        }

        // 其他导航命令
        const platformMsg: PlatformMessage = {
          platform: this.name,
          chatId,
          userId,
          content: `[callback]${navCommand}`,
        }
        await this.handler(platformMsg)
        return { toast: { type: 'info', content: `导航: ${navCommand}` } }
      }

      // 处理命令 (cmd:)
      if (actionStr.startsWith('cmd:')) {
        const command = actionStr.slice(4) // 去掉 "cmd:" 前缀
        logger.info('Card action received', { chatId, userId, command })

        // 包装为 [callback] 消息，复用 engine 回调逻辑
        const platformMsg: PlatformMessage = {
          platform: this.name,
          chatId,
          userId,
          content: `[callback]${command}`,
        }

        await this.handler(platformMsg)

        // 返回更新后的卡片（显示已选择）
        return {
          toast: { type: 'info', content: `已执行: ${command}` },
        }
      }

      return undefined
    } catch (error) {
      logger.error('Error handling card action', { error: String(error) })
      return undefined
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

  /** 发送消息（飞书统一使用卡片） */
  async send(chatId: string, text: string, options?: SendOptions): Promise<void> {
    const sessionKey = `feishu:${chatId}`
    try {
      await this.client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'interactive',
          content: buildCard(text, options?.inlineKeyboard, sessionKey),
        },
      })
    } catch (error) {
      logger.error('Error sending Feishu message', { chatId, error: String(error) })
    }
  }

  /** 开始流式发送消息 */
  async sendStreaming(chatId: string, _options?: SendOptions): Promise<StreamingController> {
    const controller = new FeishuStreamingController(this.client, chatId)
    await controller.init()
    return controller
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

  /** 发送帮助卡片 */
  async sendHelpCard(chatId: string, groupKey?: string): Promise<void> {
    try {
      const sessionKey = `feishu:${chatId}`
      await this.client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'interactive',
          content: buildHelpCard(groupKey, sessionKey),
        },
      })
    } catch (error) {
      logger.error('Error sending help card', { chatId, error: String(error) })
    }
  }
}
