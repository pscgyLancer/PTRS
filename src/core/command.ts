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
  const cmd = parts[0]?.replace(/@.*$/, '').toLowerCase() as CommandType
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
  /sessions [page]   - 列出 Claude Code 历史会话
  /switch <n>        - 切换到第 n 个历史会话
  /clear             - 清除当前会话
  /stop              - 停止当前对话

配置设置:
  /mode [mode]       - 设置权限模式
                       可选: default, acceptEdits, bypassPermissions, plan
  /model [model]     - 设置模型
  /dir [arg]         - 切换工作目录
                       /dir        - 显示历史记录
                       /dir <n>    - 切换到历史记录第n个
                       /dir <path> - 切换到指定路径
  /mcp [on|off] [name] - 管理 MCP 服务器
                       /mcp            - 列出 MCP 服务器状态
                       /mcp on         - 启用所有 MCP 服务器
                       /mcp off        - 禁用所有 MCP 服务器
                       /mcp on <name>  - 启用指定 MCP 服务器
                       /mcp off <name> - 禁用指定 MCP 服务器
                       /mcp reload     - 重新加载配置

信息查看:
  /whoami            - 查看当前用户 ID
  /status            - 查看当前会话状态
  /skills            - 列出可用技能/工具
  /chatlog [level]   - 查看运行日志
                       /chatlog          - 显示最近日志 (info+)
                       /chatlog debug    - 显示 debug 及以上
                       /chatlog error    - 仅显示 error
  /help              - 显示此帮助`
}
