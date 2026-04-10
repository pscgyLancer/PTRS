// 飞书平台实现

import * as lark from '@larksuiteoapi/node-sdk'
import { Readable } from 'stream'
import type { Platform, PlatformMessage, MessageHandler, SendOptions, FeishuConfig, StreamingController, InlineKeyboardRow, CardDataProvider, SkillsCardData, Attachment } from '../core/types.js'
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
    title: '会话管理',
    items: [
      { command: '/new', desc: '创建新会话', action: 'act:/new' },
      { command: '/sessions', desc: '列出活跃会话', action: 'nav:/sessions' },
      { command: '/clear', desc: '清除当前会话', action: 'act:/clear' },
      { command: '/stop', desc: '停止对话', action: 'act:/stop' },
      { command: '/switch', desc: '切换会话', action: 'nav:/sessions' },
    ],
  },
  {
    key: 'config',
    title: 'Agent配置',
    items: [
      { command: '/mode', desc: '设置权限模式', action: 'nav:/mode' },
      { command: '/model', desc: '设置模型', action: 'nav:/model' },
      { command: '/dir', desc: '切换工作目录', action: 'nav:/dir' },
    ],
  },
  {
    key: 'info',
    title: '工具',
    items: [
      { command: '/skills', desc: '列出可用技能', action: 'nav:/skills' },
    ],
  },
  {
    key: 'system',
    title: '系统',
    items: [
      { command: '/status', desc: '查看当前状态', action: 'nav:/status' },
    ],
  },
]

const defaultGroupKey = 'session'

/** 构建飞书帮助卡片对象（用于回调响应） */
function buildHelpCardMap(groupKey: string = defaultGroupKey, sessionKey?: string): Record<string, unknown> {
  const normalizedKey = groupKey.toLowerCase().trim()
  const currentGroup = helpGroups.find(g => g.key === normalizedKey) || helpGroups[0]

  const elements: Record<string, unknown>[] = []

  // 1. 构建分组标签按钮行（每行最多 2 个，强制左右布局）
  for (let i = 0; i < helpGroups.length; i += 2) {
    const tabColumns = []
    for (let j = i; j < Math.min(i + 2, helpGroups.length); j++) {
      const group = helpGroups[j]
      const isActive = group.key === currentGroup.key
      tabColumns.push({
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
      })
    }
    // 如果这一行只有一个按钮，添加一个空占位列实现左右布局
    if (tabColumns.length === 1) {
      tabColumns.push({
        tag: 'column',
        width: 'weighted',
        weight: 1,
        vertical_align: 'center',
        horizontal_align: 'center',
        elements: [], // 空元素占位
      })
    }
    // 使用 flex_mode: 'bisect' 实现左右布局
    elements.push({
      tag: 'column_set',
      flex_mode: 'bisect',
      columns: tabColumns,
    })
  }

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
      title: { tag: 'plain_text', content: '🤖 PTRS 帮助中心' },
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

/** 构建带返回按钮的结果卡片 */
function buildResultCard(
  title: string,
  content: string,
  sessionKey?: string,
  buttons?: { text: string; action: string }[]
): Record<string, unknown> {
  const elements: Record<string, unknown>[] = [
    { tag: 'markdown', content },
  ]

  // 添加自定义按钮
  if (buttons && buttons.length > 0) {
    const columns = buttons.map(btn => ({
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
            action: btn.action,
            ...(sessionKey ? { session_key: sessionKey } : {}),
          },
        },
      ],
    }))
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      columns,
    })
  }

  // 添加返回按钮
  elements.push({
    tag: 'column_set',
    flex_mode: 'none',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        vertical_align: 'center',
        horizontal_align: 'center',
        elements: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '◀ 返回帮助' },
            type: 'primary',
            value: {
              action: 'nav:/help',
              ...(sessionKey ? { session_key: sessionKey } : {}),
            },
          },
        ],
      },
    ],
  })

  return {
    schema: '2.0',
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: title },
      template: 'blue',
    },
    body: { elements },
  }
}

/** 构建选择列表卡片（如模式选择、模型选择）
 * cc-connect 风格：显示选项列表，当前选项带标记，点击切换
 */
function buildSelectCard(
  title: string,
  current: string,
  options: { key: string; label: string; desc?: string }[],
  command: string,
  sessionKey?: string
): Record<string, unknown> {
  const elements: Record<string, unknown>[] = []

  // 构建选项列表，当前选项带 ▶ 标记
  const optionsText = options.map(opt => {
    const marker = opt.key === current ? '▶' : '◻'
    const desc = opt.desc ? ` — ${opt.desc}` : ''
    return `${marker} **${opt.label}**${desc}`
  }).join('\n')
  elements.push({ tag: 'markdown', content: optionsText })

  // 每个选项一个按钮
  for (const opt of options) {
    const isActive = opt.key === current
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      columns: [
        {
          tag: 'column',
          width: 'weighted',
          weight: 1,
          vertical_align: 'center',
          horizontal_align: 'center',
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: isActive ? `✓ ${opt.label}` : opt.label },
              type: isActive ? 'primary' : 'default',
              value: {
                action: isActive ? '' : `act:${command} ${opt.key}`,
                ...(sessionKey ? { session_key: sessionKey } : {}),
              },
            },
          ],
        },
      ],
    })
  }

  // 返回按钮
  elements.push({ tag: 'hr' })
  elements.push({
    tag: 'column_set',
    flex_mode: 'none',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        vertical_align: 'center',
        horizontal_align: 'center',
        elements: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '◀ 返回帮助' },
            type: 'default',
            value: {
              action: 'nav:/help',
              ...(sessionKey ? { session_key: sessionKey } : {}),
            },
          },
        ],
      },
    ],
  })

  return {
    schema: '2.0',
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: title },
      template: 'blue',
    },
    body: { elements },
  }
}

/** 截断路径显示 */
function truncPath(absPath: string): string {
  const r = [...absPath]
  if (r.length <= 56) return absPath
  return r.slice(0, 53).join('') + '…'
}

/** 构建目录选择卡片 */
function buildDirCard(
  currentDir: string,
  history: string[],
  sessionKey?: string
): Record<string, unknown> {
  const elements: Record<string, unknown>[] = []

  // 当前目录
  elements.push({
    tag: 'markdown',
    content: `📁 **当前工作目录**\n\`${currentDir}\``,
  })

  if (history.length > 1) {
    elements.push({ tag: 'hr' })
    elements.push({ tag: 'markdown', content: '**历史记录:**' })

    // 每个目录一行
    for (let i = 0; i < history.length; i++) {
      const dir = history[i]
      const isCurrent = dir === currentDir
      const displayPath = truncPath(dir)

      if (isCurrent) {
        // 当前目录只显示文本，不显示按钮
        elements.push({
          tag: 'markdown',
          content: `▶️ \`${displayPath}\``,
        })
      } else {
        // 非当前目录带选择按钮
        elements.push({
          tag: 'column_set',
          flex_mode: 'none',
          columns: [
            {
              tag: 'column',
              width: 'weighted',
              weight: 5,
              vertical_align: 'center',
              elements: [{ tag: 'markdown', content: `\`${displayPath}\`` }],
            },
            {
              tag: 'column',
              width: 'auto',
              vertical_align: 'center',
              elements: [{
                tag: 'button',
                text: { tag: 'plain_text', content: '选择' },
                type: 'default',
                value: {
                  action: `act:/dir select ${i + 1}`,
                  ...(sessionKey ? { session_key: sessionKey } : {}),
                },
              }],
            },
          ],
        })
      }
    }
  }

  // 返回按钮
  elements.push({ tag: 'hr' })
  elements.push({
    tag: 'column_set',
    flex_mode: 'none',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        vertical_align: 'center',
        horizontal_align: 'center',
        elements: [{
          tag: 'button',
          text: { tag: 'plain_text', content: '◀ 返回帮助' },
          type: 'default',
          value: {
            action: 'nav:/help',
            ...(sessionKey ? { session_key: sessionKey } : {}),
          },
        }],
      },
    ],
  })

  return {
    schema: '2.0',
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: '📁 工作目录' },
      template: 'blue',
    },
    body: { elements },
  }
}

/** 格式化运行时间 */
function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)

  if (days > 0) {
    return `${days}天 ${hours}小时 ${minutes}分钟`
  }
  if (hours > 0) {
    return `${hours}小时 ${minutes}分钟`
  }
  return `${minutes}分钟`
}

/** 构建状态卡片 */
function buildStatusCard(
  data: { model: string; mode: string; workDir: string; platformNames: string[]; sessionCount: number; uptime: number },
  sessionKey?: string
): Record<string, unknown> {
  const uptimeStr = formatUptime(data.uptime)
  const platformsStr = data.platformNames.length > 0 ? data.platformNames.join(', ') : '-'

  const content = `**🤖 Agent**: Claude
**📋 模型**: ${data.model}
**⚙️ 模式**: ${data.mode}
**📁 工作目录**: \`${data.workDir}\`
**🔌 平台**: ${platformsStr}
**💬 会话数**: ${data.sessionCount}
**⏱️ 运行时间**: ${uptimeStr}`

  const elements: Record<string, unknown>[] = [
    { tag: 'markdown', content },
  ]

  // 返回按钮
  elements.push({ tag: 'hr' })
  elements.push({
    tag: 'column_set',
    flex_mode: 'none',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        vertical_align: 'center',
        horizontal_align: 'center',
        elements: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '◀ 返回帮助' },
            type: 'default',
            value: {
              action: 'nav:/help',
              ...(sessionKey ? { session_key: sessionKey } : {}),
            },
          },
        ],
      },
    ],
  })

  return {
    schema: '2.0',
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: '📊 当前状态' },
      template: 'green',
    },
    body: { elements },
  }
}

/** 构建版本卡片 */
function buildVersionCard(sessionKey?: string): Record<string, unknown> {
  const content = `**PTRS**

版本：1.0.0
基于 Claude SDK 构建
支持多平台消息桥接

📋 功能:
- 多平台支持 (Telegram, 飞书)
- 会话管理
- 技能系统
- 流式响应`

  const elements: Record<string, unknown>[] = [
    { tag: 'markdown', content },
  ]

  // 返回按钮
  elements.push({ tag: 'hr' })
  elements.push({
    tag: 'column_set',
    flex_mode: 'none',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        vertical_align: 'center',
        horizontal_align: 'center',
        elements: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '◀ 返回帮助' },
            type: 'default',
            value: {
              action: 'nav:/help',
              ...(sessionKey ? { session_key: sessionKey } : {}),
            },
          },
        ],
      },
    ],
  })

  return {
    schema: '2.0',
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: '📋 版本信息' },
      template: 'blue',
    },
    body: { elements },
  }
}

/** 截断文本显示 */
function truncText(text: string, maxLen: number = 40): string {
  const r = [...text]
  if (r.length <= maxLen) return text
  return r.slice(0, maxLen).join('') + '…'
}

/** 格式化时间 */
function formatTime(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${month}-${day} ${hours}:${minutes}`
}

/** 构建会话列表卡片 */
function buildSessionListCard(
  data: { agentName: string; total: number; page: number; totalPages: number; sessions: Array<{ id: string; summary: string; messageCount: number; modifiedAt: Date; isActive: boolean }> },
  sessionKey?: string
): Record<string, unknown> {
  const elements: Record<string, unknown>[] = []

  // 标题
  let titleStr
  if (data.totalPages > 1) {
    titleStr = `${data.agentName} - 会话列表 (${data.page}/${data.totalPages})`
  } else {
    titleStr = `${data.agentName} - 会话列表 (${data.total})`
  }
  elements.push({ tag: 'markdown', content: `**${titleStr}**` })

  if (data.sessions.length === 0) {
    elements.push({ tag: 'markdown', content: '暂无活跃会话' })
  } else {
    elements.push({ tag: 'hr' })
    
    // 会话列表项
    for (let i = 0; i < data.sessions.length; i++) {
      const s = data.sessions[i]
      const marker = s.isActive ? '▶' : '◻'
      const displayName = s.summary ? `📌 ${truncText(s.summary)}` : '💬 空会话'
      const btnType = s.isActive ? 'primary' : 'default'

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
                content: `${marker} **${i + 1}.** ${displayName} · **${s.messageCount}** 条消息 · ${formatTime(s.modifiedAt)}`,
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
                text: { tag: 'plain_text', content: s.isActive ? '▶ 当前' : '切换' },
                type: btnType,
                value: {
                  action: s.isActive ? 'nav:/sessions' : `act:/switch ${i + 1}`,
                  ...(sessionKey ? { session_key: sessionKey } : {}),
                },
              },
            ],
          },
        ],
      })
    }
  }

  // 导航按钮
  const navBtns = []
  if (data.page > 1) {
    navBtns.push({
      tag: 'column',
      width: 'weighted',
      weight: 1,
      vertical_align: 'center',
      horizontal_align: 'center',
      elements: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '⬅ 上一页' },
          type: 'default',
          value: {
            action: `nav:/sessions ${data.page - 1}`,
            ...(sessionKey ? { session_key: sessionKey } : {}),
          },
        },
      ],
    })
  }
  if (data.page < data.totalPages) {
    navBtns.push({
      tag: 'column',
      width: 'weighted',
      weight: 1,
      vertical_align: 'center',
      horizontal_align: 'center',
      elements: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '下一页 ➡' },
          type: 'default',
          value: {
            action: `nav:/sessions ${data.page + 1}`,
            ...(sessionKey ? { session_key: sessionKey } : {}),
          },
        },
      ],
    })
  }
  if (navBtns.length > 0) {
    elements.push({ tag: 'hr' })
    elements.push({
      tag: 'column_set',
      flex_mode: 'bisect',
      columns: navBtns,
    })
  }

  // 返回按钮
  elements.push({
    tag: 'column_set',
    flex_mode: 'none',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 1,
        vertical_align: 'center',
        horizontal_align: 'center',
        elements: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '◀ 返回帮助' },
            type: 'default',
            value: {
              action: 'nav:/help',
              ...(sessionKey ? { session_key: sessionKey } : {}),
            },
          },
        ],
      },
    ],
  })

  if (data.totalPages > 1) {
    elements.push({
      tag: 'markdown',
      content: `> 💡 提示：第 ${data.page} 页，共 ${data.totalPages} 页`,
    })
  }

  return {
    schema: '2.0',
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: '💬 会话列表' },
      template: 'turquoise',
    },
    body: { elements },
  }
}

/** 构建技能列表卡片 */
function buildSkillsCard(
  data: SkillsCardData,
  sessionKey?: string
): Record<string, unknown> {
  const elements: Record<string, unknown>[] = []

  // 项目级 skills
  if (data.projectSkills.length > 0) {
    elements.push({
      tag: 'markdown',
      content: `**📁 项目级** (\`${truncPath(data.projectDir)}\`):\n${data.projectSkills.map(s => `• /${s.name} — ${s.description}`).join('\n')}`,
    })
  }

  // 全局 skills
  if (data.globalSkills.length > 0) {
    elements.push({
      tag: 'markdown',
      content: `**🌐 全局** (\`${truncPath(data.globalDir)}\`):\n${data.globalSkills.map(s => `• /${s.name} — ${s.description}`).join('\n')}`,
    })
  }

  if (data.projectSkills.length === 0 && data.globalSkills.length === 0) {
    elements.push({
      tag: 'markdown',
      content: '暂无 Skills\n\n> 💡 在 `.claude/skills/` 目录下创建 `SKILL.md` 文件添加自定义 skills',
    })
  }

  // 返回按钮
  elements.push({ tag: 'hr' })
  elements.push({
    tag: 'column_set',
    flex_mode: 'none',
    columns: [{
      tag: 'column',
      width: 'weighted',
      weight: 1,
      vertical_align: 'center',
      horizontal_align: 'center',
      elements: [{
        tag: 'button',
        text: { tag: 'plain_text', content: '◀ 返回帮助' },
        type: 'default',
        value: {
          action: 'nav:/help',
          ...(sessionKey ? { session_key: sessionKey } : {}),
        },
      }],
    }],
  })

  return {
    schema: '2.0',
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: '🔧 可用技能/工具' },
      template: 'blue',
    },
    body: { elements },
  }
}

/** 将 inlineKeyboard 转为飞书卡片 column_set 元素（Schema V2 不支持 action 标签） */
function buildActions(keyboard: InlineKeyboardRow[], sessionKey?: string): Record<string, unknown>[] {
  return keyboard.map(row => {
    const columns = row.map(btn => {
      // 权限按钮（perm: 前缀）保持原样，其他按钮添加 cmd: 前缀
      const actionPrefix = (btn.callbackData || btn.text).startsWith('perm:') ? '' : 'cmd:'
      return {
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
              action: `${actionPrefix}${btn.callbackData || btn.text}`,
              ...(sessionKey ? { session_key: sessionKey } : {}),
            },
          },
        ],
      }
    })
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
  private cardDataProvider?: CardDataProvider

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
      const parsed = this.parseContent(message.content || '', message.message_type)

      if (!parsed) return

      // 下载附件（如果有）
      let attachments: Attachment[] | undefined
      if (parsed.imageKey && message.message_id) {
        const att = await this.downloadResource(message.message_id, parsed.imageKey, 'image')
        if (att) attachments = [att]
      } else if (parsed.fileKey && message.message_id) {
        const att = await this.downloadResource(message.message_id, parsed.fileKey, 'file', parsed.fileName)
        if (att) attachments = [att]
      }

      const content = parsed.text
      // 非文本消息且下载失败时跳过
      if (!content && !attachments?.length) return

      // 立即打印接收日志
      logger.info('Message received', {
        chatId: message.chat_id,
        user: msgData.sender?.sender_id?.open_id,
        msg: content.slice(0, 50),
        attachments: attachments?.length || 0,
      })

      const platformMsg: PlatformMessage = {
        platform: this.name,
        chatId: message.chat_id || '',
        userId: msgData.sender?.sender_id?.open_id || '',
        content,
        messageId: message.message_id,
        attachments,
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

        // 导航到模式选择
        if (navCommand === '/mode') {
          const currentMode = this.cardDataProvider?.getStatusCardData(chatId)?.mode || 'default'
          return {
            card: {
              type: 'raw',
              data: buildSelectCard(
                '⚙️ 权限模式',
                currentMode,
                [
                  { key: 'default', label: '🔒 默认', desc: '需要确认每个操作' },
                  { key: 'acceptEdits', label: '✏️ 接受编辑', desc: '自动接受编辑操作' },
                  { key: 'bypassPermissions', label: '⚡ 绕过权限', desc: '跳过所有权限检查' },
                  { key: 'plan', label: '📋 计划模式', desc: '先规划后执行' },
                ],
                '/mode',
                sessionKey
              ),
            },
          }
        }

        // 导航到模型选择
        if (navCommand === '/model') {
          const currentModel = this.cardDataProvider?.getStatusCardData(chatId)?.model || ''
          return {
            card: {
              type: 'raw',
              data: buildSelectCard(
                '🤖 模型选择',
                currentModel,
                [
                  { key: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
                  { key: 'claude-opus-4-6', label: 'Opus 4.6' },
                  { key: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5' },
                ],
                '/model',
                sessionKey
              ),
            },
          }
        }

        // 导航到状态
        if (navCommand === '/status') {
          if (this.cardDataProvider) {
            const statusData = this.cardDataProvider.getStatusCardData(chatId)
            return {
              card: {
                type: 'raw',
                data: buildStatusCard(statusData, sessionKey),
              },
            }
          }
          return {
            card: {
              type: 'raw',
              data: buildResultCard(
                '📊 当前状态',
                '无法获取状态信息',
                sessionKey
              ),
            },
          }
        }

        // 导航到目录选择
        if (navCommand === '/dir') {
          // 从 provider 获取目录数据
          if (this.cardDataProvider) {
            const dirData = this.cardDataProvider.getDirCardData(chatId)
            return {
              card: {
                type: 'raw',
                data: buildDirCard(dirData.currentDir, dirData.history, sessionKey),
              },
            }
          }
          // 没有 provider 时返回提示
          return {
            card: {
              type: 'raw',
              data: buildResultCard(
                '📁 工作目录',
                '无法获取目录信息',
                sessionKey
              ),
            },
          }
        }

        // 导航到会话列表
        if (navCommand.startsWith('/sessions')) {
          let page = 1
          const navArgs = navCommand.split(/\s+/)
          if (navArgs.length > 1) {
            const parsedPage = parseInt(navArgs[1])
            if (!isNaN(parsedPage) && parsedPage > 0) {
              page = parsedPage
            }
          }
          if (this.cardDataProvider) {
            const listData = await this.cardDataProvider.getSessionListCardData(chatId, page)
            return {
              card: {
                type: 'raw',
                data: buildSessionListCard(listData, sessionKey),
              },
            }
          }
          return {
            card: {
              type: 'raw',
              data: buildResultCard(
                '💬 活跃会话',
                '暂无活跃会话',
                sessionKey
              ),
            },
          }
        }

        // 导航到技能列表
        if (navCommand === '/skills') {
          if (this.cardDataProvider) {
            const skillsData = await this.cardDataProvider.getSkillsCardData(chatId)
            return {
              card: {
                type: 'raw',
                data: buildSkillsCard(skillsData, sessionKey),
              },
            }
          }
          return {
            card: {
              type: 'raw',
              data: buildResultCard('🔧 技能列表', '无法获取技能信息', sessionKey),
            },
          }
        }

        // 其他导航命令 - 通过回调处理
        const platformMsg: PlatformMessage = {
          platform: this.name,
          chatId,
          userId,
          content: `[card-nav]${navCommand}`,
        }
        await this.handler(platformMsg)
        return { toast: { type: 'info', content: `导航: ${navCommand}` } }
      }

      // 处理 perm: 前缀（权限按钮，点击后更新卡片显示结果）
      if (actionStr.startsWith('perm:')) {
        const callbackData = actionStr
        logger.info('Feishu permission callback', { chatId, userId, callbackData })
        
        // 解析权限操作
        const parts = callbackData.split(':')
        const action = parts[1]  // allow / deny / allowAll
        const requestId = parts.slice(2).join(':')
        
        // 发送回调给 Engine 处理
        const platformMsg: PlatformMessage = {
          platform: this.name,
          chatId,
          userId,
          content: `[callback]${callbackData}`,
          isCallback: true,
        }
        await this.handler(platformMsg)
        
        // 返回更新的卡片显示结果
        let resultLabel = ''
        let resultColor = 'green'
        if (action === 'allow') {
          resultLabel = '✅ 已允许'
          resultColor = 'green'
        } else if (action === 'deny') {
          resultLabel = '❌ 已拒绝'
          resultColor = 'red'
        } else if (action === 'allowAll') {
          resultLabel = '✅ 本次会话自动允许'
          resultColor = 'green'
        }
        
        return {
          toast: { type: 'info', content: resultLabel },
          card: {
            type: 'raw',
            data: buildResultCard(
              resultLabel,
              `权限请求已处理：${action === 'allowAll' ? '已开启会话自动允许' : `操作已${action === 'allow' ? '允许' : '拒绝'}`}`,
              sessionKey
            ),
          },
        }
      }

      // 处理 cmd: 前缀（来自 buildCard 的 inlineKeyboard 转换）
      if (actionStr.startsWith('cmd:')) {
        const callbackData = actionStr.slice(4)
        logger.info('Card cmd callback', { chatId, userId, callbackData })
        const platformMsg: PlatformMessage = {
          platform: this.name,
          chatId,
          userId,
          content: `[callback]${callbackData}`,
          isCallback: true,
        }
        await this.handler(platformMsg)
        return { toast: { type: 'info', content: '已处理' } }
      }

      // 处理执行命令 (act:) - 执行后返回结果卡片
      if (actionStr.startsWith('act:')) {
        const command = actionStr.slice(4) // 去掉 "act:" 前缀
        logger.info('Card action execute', { chatId, userId, command })

        // 解析命令和参数
        const parts = command.split(' ')
        const cmd = parts[0]
        const args = parts.slice(1).join(' ')

        // 立即执行命令
        const platformMsg: PlatformMessage = {
          platform: this.name,
          chatId,
          userId,
          content: `[card-act]${command}`,
        }
        await this.handler(platformMsg)

        // 返回对应的结果卡片
        if (cmd === '/new') {
          return {
            toast: { type: 'success', content: '✅ 新会话已创建' },
            card: {
              type: 'raw',
              data: buildResultCard(
                '✅ 新会话',
                '新会话已创建，可以开始对话了。',
                sessionKey
              ),
            },
          }
        }

        if (cmd === '/clear') {
          return {
            toast: { type: 'success', content: '✅ 会话已清除' },
            card: {
              type: 'raw',
              data: buildResultCard(
                '✅ 会话已清除',
                '当前会话已清除，可以开始新对话。',
                sessionKey
              ),
            },
          }
        }

        if (cmd === '/stop') {
          return {
            toast: { type: 'success', content: '⏹️ 对话已停止' },
            card: {
              type: 'raw',
              data: buildResultCard(
                '⏹️ 对话已停止',
                '当前对话已停止。',
                sessionKey
              ),
            },
          }
        }

        if (cmd === '/mode') {
          return {
            toast: { type: 'success', content: `✅ 模式已设置为 ${args}` },
            card: {
              type: 'raw',
              data: buildSelectCard(
                '⚙️ 权限模式',
                args,
                [
                  { key: 'default', label: '🔒 默认', desc: '需要确认每个操作' },
                  { key: 'acceptEdits', label: '✏️ 接受编辑', desc: '自动接受编辑操作' },
                  { key: 'bypassPermissions', label: '⚡ 绕过权限', desc: '跳过所有权限检查' },
                  { key: 'plan', label: '📋 计划模式', desc: '先规划后执行' },
                ],
                '/mode',
                sessionKey
              ),
            },
          }
        }

        if (cmd === '/model') {
          return {
            toast: { type: 'success', content: `✅ 模型已设置为 ${args}` },
            card: {
              type: 'raw',
              data: buildSelectCard(
                '🤖 模型选择',
                args,
                [
                  { key: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
                  { key: 'claude-opus-4-6', label: 'Opus 4.6' },
                  { key: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5' },
                ],
                '/model',
                sessionKey
              ),
            },
          }
        }

        // 处理目录切换命令
        if (cmd === '/dir') {
          // 执行后刷新目录卡片
          if (this.cardDataProvider) {
            const dirData = this.cardDataProvider.getDirCardData(chatId)
            return {
              toast: { type: 'success', content: '✅ 已切换到选定目录' },
              card: {
                type: 'raw',
                data: buildDirCard(dirData.currentDir, dirData.history, sessionKey),
              },
            }
          }
        }

        // 处理会话切换命令
        if (cmd === '/switch') {
          let targetIndex = 0
          if (args && !isNaN(parseInt(args))) {
            targetIndex = parseInt(args)
          }
          
          // 计算目标会话所在页
          const pageSize = 10
          const currentPage = Math.ceil(targetIndex / pageSize) || 1
          
          // 返回刷新后的会话列表卡片
          if (this.cardDataProvider) {
            const listData = await this.cardDataProvider.getSessionListCardData(chatId, currentPage)
            return {
              toast: { type: 'success', content: `✅ 已切换到会话 #${targetIndex}` },
              card: {
                type: 'raw',
                data: buildSessionListCard(listData, sessionKey),
              },
            }
          }
          
          // 如果没有 provider，返回简单提示
          return {
            toast: { type: 'success', content: `✅ 已切换到会话 #${targetIndex}` },
            card: {
              type: 'raw',
              data: buildResultCard(
                '✅ 切换成功',
                `已切换到第 ${targetIndex} 个会话`,
                sessionKey,
                [{ text: '◀ 返回帮助', action: 'nav:/help' }]
              ),
            },
          }
        }

        // 默认返回帮助卡片
        return {
          toast: { type: 'info', content: `已执行: ${command}` },
          card: {
            type: 'raw',
            data: buildHelpCardMap(undefined, sessionKey),
          },
        }
      }

      return undefined
    } catch (error) {
      logger.error('Error handling card action', { error: String(error) })
      return undefined
    }
  }

  /** 解析消息内容，返回 { text, imageKey?, fileKey?, fileName? } */
  private parseContent(content: string, messageType?: string): { text: string; imageKey?: string; fileKey?: string; fileName?: string } | null {
    try {
      const parsed = JSON.parse(content)

      if (messageType === 'text') {
        if (typeof parsed.text === 'string') {
          return { text: parsed.text }
        }
        return null
      }

      if (messageType === 'post') {
        if (Array.isArray(parsed.content)) {
          const text = parsed.content
            .flat()
            .filter((block: { text?: string }) => block?.text)
            .map((block: { text?: string }) => block.text)
            .join('')
          return text ? { text } : null
        }
        return null
      }

      if (messageType === 'image') {
        return { text: '', imageKey: parsed.image_key }
      }

      if (messageType === 'file') {
        return { text: '', fileKey: parsed.file_key, fileName: parsed.file_name || 'file' }
      }

    } catch {
      if (messageType === 'text' || messageType === 'post') {
        return { text: content }
      }
    }

    return null
  }

  /** 发送消息（飞书统一使用卡片），返回 messageId */
  async send(chatId: string, text: string, options?: SendOptions): Promise<string> {
    const sessionKey = `feishu:${chatId}`
    try {
      const result = await this.client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'interactive',
          content: buildCard(text, options?.inlineKeyboard, sessionKey),
        },
      })
      return result.data?.message_id || ''
    } catch (error) {
      logger.error('Error sending Feishu message', { chatId, error: String(error) })
      return ''
    }
  }

  /** 发送可折叠消息（使用飞书折叠面板），返回 messageId */
  async sendCollapsible(chatId: string, title: string, content: string, _options?: SendOptions): Promise<string> {
    try {
      const cardContent = buildCollapsibleCard(title, content)
      const result = await this.client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'interactive',
          content: cardContent,
        },
      })
      return result.data?.message_id || ''
    } catch (error) {
      logger.error('Error sending Feishu collapsible message', { chatId, error: String(error) })
      // 降级：发送普通消息
      return this.send(chatId, `${title}\n${content}`, _options)
    }
  }

  /** 删除消息 */
  async deleteMessage(chatId: string, messageId: string): Promise<void> {
    try {
      await this.client.im.message.delete({
        path: { message_id: messageId },
      })
      logger.debug('Feishu message deleted', { chatId, messageId })
    } catch (error) {
      logger.error('Error deleting Feishu message', { chatId, messageId, error: String(error) })
    }
  }

  /** 编辑已有消息（更新卡片内容） */
  async editMessage(_chatId: string, messageId: string, text: string, _options?: SendOptions): Promise<void> {
    try {
      // text 参数已经是卡片 JSON 字符串（由 buildUnifiedCard 生成）
      // 飞书需要使用 patch 更新卡片内容
      await this.client.im.message.patch({
        path: { message_id: messageId },
        data: { content: text },
      })
      logger.debug('Feishu message edited', { messageId })
    } catch (error) {
      const errStr = String(error)
      // 忽略 "not modified" 错误
      if (!errStr.includes('not modified')) {
        logger.error('Error editing Feishu message', { messageId, error: errStr })
        throw error
      }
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

  /** 下载飞书消息资源（图片/文件）并转为 Attachment */
  private async downloadResource(messageId: string, fileKey: string, type: 'image' | 'file', fileName?: string): Promise<Attachment | null> {
    try {
      const res = await this.client.im.messageResource.get({
        params: { type },
        path: { message_id: messageId, file_key: fileKey },
      })

      // 从可读流获取数据
      const stream = res.getReadableStream() as Readable
      const chunks: Buffer[] = []
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      const buffer = Buffer.concat(chunks)
      const base64 = buffer.toString('base64')

      // 根据类型推断 MIME
      let mimeType = 'application/octet-stream'
      if (type === 'image') {
        mimeType = 'image/png' // 飞书图片默认按 PNG 处理
      } else if (fileName) {
        const ext = fileName.split('.').pop()?.toLowerCase()
        const mimeMap: Record<string, string> = {
          pdf: 'application/pdf',
          doc: 'application/msword',
          docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          xls: 'application/vnd.ms-excel',
          xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          ppt: 'application/vnd.ms-powerpoint',
          pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          txt: 'text/plain',
          csv: 'text/csv',
          jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
          zip: 'application/zip', rar: 'application/x-rar-compressed',
        }
        if (ext && mimeMap[ext]) mimeType = mimeMap[ext]
      }

      return {
        type: type === 'image' ? 'image' : (mimeType.startsWith('image/') ? 'image' : 'file'),
        name: fileName || (type === 'image' ? 'image.png' : 'file'),
        mimeType,
        data: base64,
      }
    } catch (error) {
      logger.error('Error downloading Feishu resource', { messageId, fileKey, type, error: String(error) })
      return null
    }
  }

  /** 发送图片 */
  async sendImage(chatId: string, imageData: Buffer, caption?: string, _filename?: string): Promise<void> {
    try {
      // 上传图片获取 image_key
      const uploadRes = await this.client.im.image.create({
        data: {
          image_type: 'message',
          image: imageData,
        },
      })
      const imageKey = (uploadRes as { image_key?: string })?.image_key
      if (!imageKey) {
        logger.error('Failed to upload image to Feishu')
        return
      }

      // 发送图片消息
      await this.client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'image',
          content: JSON.stringify({ image_key: imageKey }),
        },
      })

      // 如果有 caption，追加一条文字消息
      if (caption) {
        await this.send(chatId, caption)
      }
    } catch (error) {
      logger.error('Error sending Feishu image', { chatId, error: String(error) })
    }
  }

  /** 发送文件 */
  async sendFile(chatId: string, fileData: Buffer, filename: string, caption?: string): Promise<void> {
    try {
      // 推断文件类型
      const ext = filename.split('.').pop()?.toLowerCase() || ''
      let fileType: 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream' | 'mp4' | 'opus' = 'stream'
      if (ext === 'pdf') fileType = 'pdf'
      else if (ext === 'mp4' || ext === 'avi') fileType = 'mp4'
      else if (['doc', 'docx'].includes(ext)) fileType = 'doc'
      else if (['xls', 'xlsx', 'csv'].includes(ext)) fileType = 'xls'
      else if (['ppt', 'pptx'].includes(ext)) fileType = 'ppt'

      // 上传文件获取 file_key
      const uploadRes = await this.client.im.file.create({
        data: {
          file_type: fileType,
          file_name: filename,
          file: fileData,
        },
      })
      const fileKey = (uploadRes as { file_key?: string })?.file_key
      if (!fileKey) {
        logger.error('Failed to upload file to Feishu')
        return
      }

      // 发送文件消息
      await this.client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'file',
          content: JSON.stringify({ file_key: fileKey }),
        },
      })

      if (caption) {
        await this.send(chatId, caption)
      }
    } catch (error) {
      logger.error('Error sending Feishu file', { chatId, error: String(error) })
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

  /** 设置卡片数据提供者 */
  setCardDataProvider(provider: CardDataProvider): void {
    this.cardDataProvider = provider
  }

  /** 以卡片样式发送命令结果（与 help 卡片内点击按钮一致的 UI） */
  async sendCommandCard(chatId: string, command: string, args?: string): Promise<boolean> {
    if (!this.cardDataProvider) return false

    const sessionKey = `feishu:${chatId}`
    let card: Record<string, unknown> | null = null

    switch (command) {
      case 'dir': {
        if (args) return false // 带参数的 dir 走 engine 处理
        const dirData = this.cardDataProvider.getDirCardData(chatId)
        card = buildDirCard(dirData.currentDir, dirData.history, sessionKey)
        break
      }
      case 'mode': {
        if (args) return false // 带参数的直接执行
        const currentMode = this.cardDataProvider.getStatusCardData(chatId).mode
        card = buildSelectCard(
          '⚙️ 权限模式', currentMode,
          [
            { key: 'default', label: '🔒 默认', desc: '需要确认每个操作' },
            { key: 'acceptEdits', label: '✏️ 接受编辑', desc: '自动接受编辑操作' },
            { key: 'bypassPermissions', label: '⚡ 绕过权限', desc: '跳过所有权限检查' },
            { key: 'plan', label: '📋 计划模式', desc: '先规划后执行' },
          ],
          '/mode', sessionKey,
        )
        break
      }
      case 'model': {
        if (args) return false
        const currentModel = this.cardDataProvider.getStatusCardData(chatId).model
        card = buildSelectCard(
          '🤖 模型选择', currentModel,
          [
            { key: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
            { key: 'claude-opus-4-6', label: 'Opus 4.6' },
            { key: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5' },
          ],
          '/model', sessionKey,
        )
        break
      }
      case 'status': {
        const statusData = this.cardDataProvider.getStatusCardData(chatId)
        card = buildStatusCard(statusData, sessionKey)
        break
      }
      case 'sessions': {
        const listData = await this.cardDataProvider.getSessionListCardData(chatId, 1)
        card = buildSessionListCard(listData, sessionKey)
        break
      }
      case 'skills': {
        const skillsData = await this.cardDataProvider.getSkillsCardData(chatId)
        card = buildSkillsCard(skillsData, sessionKey)
        break
      }
      default:
        return false
    }

    if (!card) return false

    try {
      await this.client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'interactive',
          content: JSON.stringify(card),
        },
      })
      return true
    } catch (error) {
      logger.error('Error sending command card', { chatId, command, error: String(error) })
      return false
    }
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

/** 构建可折叠卡片（使用飞书折叠面板组件） */
function buildCollapsibleCard(title: string, content: string): string {
  const card = {
    schema: '2.0',
    config: { wide_screen_mode: true },
    body: {
      elements: [
        {
          tag: 'collapsible_panel',
          header: {
            title: { tag: 'plain_text', content: title },
            icon: { tag: 'standard_icon', token: 'down-outlined' },
            icon_position: 'right',
          },
          elements: [
            {
              tag: 'markdown',
              content: content,
            },
          ],
        },
      ],
    },
  }
  return JSON.stringify(card)
}
