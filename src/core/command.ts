// 命令解析

import type { ParsedCommand, CommandType } from './types.js'

/** 命令前缀 */
const COMMAND_PREFIX = '/'

/** 支持的命令列表 */
const COMMANDS: CommandType[] = [
  'clear',
  'mode',
  'model',
  'help',
  'status',
  'new',
  'sessions',
  'stop',
  'dir',
  'skills',
  'switch',
  'menu',
  'mcp',
  'whoami',
  'chatlog',
  'agent',
  'git_push',
  'restart',
  'reload',
  'loop'
]

/** 无需权限检查的命令 */
const PUBLIC_COMMANDS: Set<CommandType> = new Set(['whoami', 'help', 'menu'])

/** 解析命令 */
export function parseCommand(content: string): ParsedCommand {
  const trimmed = content.trim()

  if (!trimmed.startsWith(COMMAND_PREFIX)) {
    return { isCommand: false }
  }

  const parts = trimmed.slice(1).split(/\s+/)
  // 去掉 Telegram 群聊中 /command@botname 的 @botname 后缀
  const cmd = parts[0]?.replace(/@.*$/, '').toLowerCase().replace(/-/g, '_') as CommandType
  const args = parts.slice(1).join(' ')

  if (!COMMANDS.includes(cmd)) {
    return { isCommand: false }
  }

  return {
    isCommand: true,
    type: cmd,
    args: args || undefined,
  }
}

/** 检查命令是否为公开命令（无需权限） */
export function isPublicCommand(type: CommandType): boolean {
  return PUBLIC_COMMANDS.has(type)
}

/** 获取帮助文本 */
export function getHelpText(): string {
  return `**可用命令**

会话管理:
  /new [prompt]      - 创建新会话并开始对话
  /sessions [page]   - 列出历史会话
  /switch <n>        - 切换到第 n 个历史会话
  /clear             - 清除当前会话
  /stop              - 停止当前对话

配置设置:
  /agent [name]      - 切换 Agent (claude / codex)
  /mode [mode]       - 设置权限模式
  /model [model]     - 设置模型
  /dir [arg]         - 切换工作目录
  /mcp [on|off] [name] - 管理 MCP 服务器

Git 操作:
  /git_push [msg]    - 提交并推送当前变更（可选提交信息）

信息查看:
  /whoami            - 查看当前用户 ID 和 Agent 信息
  /status            - 查看当前会话状态
  /skills            - 列出可用技能/工具
  /chatlog [level]   - 查看运行日志
  /loop <interval> <cmd> - 循环执行命令 (例: /loop 5m /git-push，默认 10m)
  /restart           - 重新编译并重启进程（npm run build && start）
  /reload            - 重新加载配置（model / mode / UI / 日志 / MCP）
  /help              - 显示此帮助`
}
