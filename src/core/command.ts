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
  'usage',
  'switch',
]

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

会话管理:
  /new [prompt]      - 创建新会话并开始对话
  /sessions          - 列出 Claude Code 历史会话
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
                       /dir -      - 切换到上一个目录
                       /dir reset  - 重置到基础目录

信息查看:
  /status            - 查看当前会话状态
  /usage             - 查看使用情况统计
  /skills            - 列出可用技能/工具
  /help              - 显示此帮助`
}
