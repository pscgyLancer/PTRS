// 命令解析

import type { ParsedCommand, CommandType } from './types.js'

/** 命令前缀 */
const COMMAND_PREFIX = '/'

/** 支持的命令列表 */
const COMMANDS: CommandType[] = ['clear', 'mode', 'model', 'help', 'status']

/** 解析命令 */
export function parseCommand(content: string): ParsedCommand {
  const trimmed = content.trim()

  if (!trimmed.startsWith(COMMAND_PREFIX)) {
    return { isCommand: false }
  }

  const parts = trimmed.slice(1).split(/\s+/)
  const cmd = parts[0]?.toLowerCase() as CommandType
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

/** 获取帮助文本 */
export function getHelpText(): string {
  return `**可用命令**

/clear - 清除当前会话
/mode [mode] - 设置权限模式 (default|acceptEdits|bypassPermissions|plan)
/model [model] - 设置模型
/status - 查看会话状态
/help - 显示此帮助`
}
