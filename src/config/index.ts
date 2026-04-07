// 配置加载

import { readFile, access, mkdir, writeFile } from 'fs/promises'
import { resolve, dirname } from 'path'
import { homedir } from 'os'
import type { AppConfig, PermissionMode } from '../core/types.js'
import { logger } from '../utils/logger.js'

/** Claude Code 设置文件结构 */
interface ClaudeCodeSettings {
  env?: Record<string, string>
  permissions?: {
    allow?: string[]
    deny?: string[]
    ask?: string[]
    defaultMode?: string
  }
  skipDangerousModePermissionPrompt?: boolean
  [key: string]: unknown
}

/** 默认配置 */
const defaultConfig: AppConfig = {
  agent: {
    model: 'claude-sonnet-4-6',
    permissions: { defaultMode: 'acceptEdits' },
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    settingSources: ['user', 'project'],
  },
  platforms: {},
  projects: [],
}

/** 默认配置文件内容 */
const defaultConfigContent = `{
  // ==================== Agent 配置 ====================
  // 与 Claude Code settings.json 结构完全一致
  "agent": {
    // 使用的 Claude 模型
    "model": "claude-sonnet-4-20250514",

    // 权限配置（与 Claude Code settings.json 完全一致）
    "permissions": {
      // 允许的操作
      "allow": ["Edit", "Write", "Bash"],
      // 拒绝的操作
      "deny": [],
      // 需要询问的操作
      "ask": [],
      // 默认权限模式
      // - default: 默认模式，每次操作都需要确认
      // - acceptEdits: 自动接受文件编辑操作
      // - bypassPermissions: 跳过所有权限检查（危险）
      // - plan: 规划模式，只生成计划不执行
      "defaultMode": "acceptEdits"
    },

    // 跳过危险模式权限提示（bypassPermissions 模式需要）
    "skipDangerousModePermissionPrompt": false,

    // 系统提示词配置
    "systemPrompt": { "type": "preset", "preset": "claude_code" },

    // 设置来源，决定 Claude Code 从哪些位置加载设置文件
    // - "user": 加载全局用户设置 ~/.claude/settings.json
    // - "project": 加载项目设置 .claude/settings.json 和 CLAUDE.md（必须包含才能加载 CLAUDE.md）
    // - "local": 加载本地设置 .claude/settings.local.json（通常存放敏感信息）
    // 可组合使用，如 ["user", "project"] 表示先加载用户设置，再加载项目设置（后者覆盖前者）
    "settingSources": ["project"]
  },

  // ==================== 平台配置 ====================
  "platforms": {
    // Telegram 平台配置
    "telegram": {
      // 是否启用该平台
      "enabled": true,

      // Bot Token，从 @BotFather 获取
      // 支持环境变量替换: \${TELEGRAM_BOT_TOKEN}
      "token": "\${TELEGRAM_BOT_TOKEN}",

      // 代理地址（可选）
      // 如果无法直连 Telegram API，可配置 HTTP/SOCKS5 代理
      // 示例: "http://127.0.0.1:7890" 或 "socks5://127.0.0.1:1080"
      // 也可通过环境变量 HTTPS_PROXY / HTTP_PROXY 设置
      // "proxy": "http://127.0.0.1:7890",

      // 允许访问的用户 ID 列表
      // 留空则允许所有用户访问
      // 示例: ["123456789", "987654321"]
      "allowedUsers": []
    },

    // 飞书平台配置
    "feishu": {
      // 是否启用该平台
      "enabled": true,

      // 飞书应用凭证
      // 从飞书开放平台获取: https://open.feishu.cn/
      "appId": "\${FEISHU_APP_ID}",
      "appSecret": "\${FEISHU_APP_SECRET}",

      // 允许访问的用户 open_id 列表
      // 留空则允许所有用户访问
      "allowedUsers": []
    }
  },

  // ==================== 项目配置 ====================
  // 定义不同平台对应的工作目录
  "projects": [
    {
      // 关联的平台: telegram 或 feishu
      "platform": "telegram",

      // 工作目录，Agent 将在此目录下执行操作
      // 可以是相对路径（相对于项目根目录）或绝对路径
      "workDir": "."
    }
    // 可配置多个项目，关联不同平台
    // {
    //   "platform": "feishu",
    //   "workDir": "/path/to/project"
    // }
  ],

  // ==================== 日志配置 ====================
  // 日志级别: debug | info | warn | error
  // - debug: 显示所有日志，包括详细的调试信息
  // - info: 显示一般信息、警告和错误（默认）
  // - warn: 只显示警告和错误
  // - error: 只显示错误
  "logLevel": "info"
}
`

/** 替换环境变量 */
function replaceEnvVars(value: string): string {
  return value.replace(/\$\{(\w+)\}/g, (_, key) => process.env[key] || '')
}

/** 递归替换对象中的环境变量 */
function deepReplaceEnvVars(obj: unknown): unknown {
  if (typeof obj === 'string') {
    return replaceEnvVars(obj)
  }
  if (Array.isArray(obj)) {
    return obj.map(deepReplaceEnvVars)
  }
  if (obj && typeof obj === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(obj)) {
      result[key] = deepReplaceEnvVars(value)
    }
    return result
  }
  return obj
}

/** 加载 Claude Code 设置 */
async function loadClaudeCodeSettings(): Promise<ClaudeCodeSettings | null> {
  const claudeSettingsPath = resolve(homedir(), '.claude', 'settings.json')

  try {
    await access(claudeSettingsPath)
  } catch {
    logger.debug('Claude Code settings not found', { path: claudeSettingsPath })
    return null
  }

  try {
    const content = await readFile(claudeSettingsPath, 'utf-8')
    const settings = JSON.parse(content) as ClaudeCodeSettings
    logger.info('Loaded Claude Code settings', { path: claudeSettingsPath })
    return settings
  } catch (error) {
    logger.error('Error loading Claude Code settings', { error: String(error) })
    return null
  }
}

/** 应用 Claude Code 环境变量 */
function applyClaudeCodeEnv(env?: Record<string, string>): void {
  if (!env) return

  // 关键环境变量映射
  const envMappings: Record<string, string> = {
    ANTHROPIC_AUTH_TOKEN: 'ANTHROPIC_API_KEY',
    ANTHROPIC_BASE_URL: 'ANTHROPIC_BASE_URL',
    ANTHROPIC_MODEL: 'CLAUDE_MODEL',
    HTTPS_PROXY: 'HTTPS_PROXY',
    HTTP_PROXY: 'HTTP_PROXY',
  }

  let applied = 0
  for (const [key, value] of Object.entries(env)) {
    // 设置原始环境变量
    if (!process.env[key]) {
      process.env[key] = value
      applied++
    }
    // 设置映射的环境变量
    const mappedKey = envMappings[key]
    if (mappedKey && !process.env[mappedKey]) {
      process.env[mappedKey] = value
    }
  }

  logger.info('Applied Claude Code environment variables', { count: applied })
}

/** 从 Claude Code 设置提取配置 */
function extractClaudeCodeConfig(settings: ClaudeCodeSettings): Partial<AppConfig> {
  const config: Partial<AppConfig> = {}

  // 提取权限模式（优先使用 permissions.defaultMode）
  const modeSource = settings.permissions?.defaultMode || settings.permissions?.defaultMode
  if (modeSource) {
    const modeMap: Record<string, PermissionMode> = {
      'default': 'default',
      'acceptEdits': 'acceptEdits',
      'bypassPermissions': 'bypassPermissions',
      'plan': 'plan',
    }
    const mode = modeMap[modeSource]
    if (mode) {
      config.agent = { permissions: { defaultMode: mode } }
      logger.debug('Extracted permission mode', { mode, source: 'permissions.defaultMode' })
    }
  }

  // 提取权限规则
  if (settings.permissions?.allow || settings.permissions?.deny || settings.permissions?.ask) {
    config.agent = {
      ...config.agent,
      permissions: {
        allow: settings.permissions.allow,
        deny: settings.permissions.deny,
        ask: settings.permissions.ask,
      },
    }
    logger.debug('Extracted permissions', { permissions: config.agent.permissions })
  }

  // 提取跳过危险模式权限提示
  if (settings.skipDangerousModePermissionPrompt !== undefined) {
    config.agent = {
      ...config.agent,
      skipDangerousModePermissionPrompt: settings.skipDangerousModePermissionPrompt,
    }
    logger.debug('Extracted skipDangerousModePermissionPrompt', {
      skip: settings.skipDangerousModePermissionPrompt,
    })
  }

  // 提取模型
  if (settings.env?.ANTHROPIC_MODEL) {
    config.agent = {
      ...config.agent,
      model: settings.env.ANTHROPIC_MODEL,
    }
    logger.debug('Extracted model', { model: settings.env.ANTHROPIC_MODEL })
  }

  return config
}

/** 解析 JSONC（带注释的 JSON） */
function parseJSONC(content: string): unknown {
  // 逐字符处理，区分字符串内外，只移除字符串外的注释
  let result = ''
  let i = 0
  let inString = false
  let escape = false

  while (i < content.length) {
    const ch = content[i]

    if (inString) {
      result += ch
      if (escape) {
        escape = false
      } else if (ch === '\\') {
        escape = true
      } else if (ch === '"') {
        inString = false
      }
      i++
    } else {
      // 检查多行注释 /* ... */
      if (ch === '/' && content[i + 1] === '*') {
        const end = content.indexOf('*/', i + 2)
        i = end === -1 ? content.length : end + 2
      }
      // 检查单行注释 // ...
      else if (ch === '/' && content[i + 1] === '/') {
        const end = content.indexOf('\n', i + 2)
        i = end === -1 ? content.length : end
      }
      // 进入字符串
      else if (ch === '"') {
        inString = true
        result += ch
        i++
      } else {
        result += ch
        i++
      }
    }
  }

  // 移除尾随逗号（JSONC 允许）
  result = result.replace(/,(\s*[}\]])/g, '$1')

  return JSON.parse(result)
}

/** 初始化配置文件 */
async function initConfigFile(configPath: string): Promise<void> {
  try {
    // 创建目录
    const configDir = dirname(configPath)
    await mkdir(configDir, { recursive: true })

    // 写入默认配置文件
    await writeFile(configPath, defaultConfigContent, 'utf-8')
    logger.info('Created default config file', { path: configPath })
  } catch (error) {
    logger.error('Failed to create config file', { error: String(error), path: configPath })
    throw error
  }
}

/** 配置验证错误 */
export class ConfigValidationError extends Error {
  constructor(public readonly issues: string[]) {
    super(`配置验证失败:\n${issues.map(i => `  - ${i}`).join('\n')}`)
    this.name = 'ConfigValidationError'
  }
}

/** 验证平台配置 */
function validatePlatformConfig(config: AppConfig): string[] {
  const issues: string[] = []
  const { platforms } = config

  // 检查是否至少启用了一个平台
  const enabledPlatforms = Object.entries(platforms || {}).filter(
    ([_, cfg]) => cfg?.enabled
  )

  if (enabledPlatforms.length === 0) {
    issues.push('没有启用任何平台 (platforms.telegram.enabled 或 platforms.feishu.enabled)')
  }

  // 验证 Telegram 配置
  if (platforms?.telegram?.enabled) {
    const tg = platforms.telegram
    if (!tg.token || tg.token === '${TELEGRAM_BOT_TOKEN}' || tg.token.trim() === '') {
      issues.push('Telegram 平台已启用但未配置 token (platforms.telegram.token)')
    }
  }

  // 验证飞书配置
  if (platforms?.feishu?.enabled) {
    const fs = platforms.feishu
    if (!fs.appId || fs.appId === '${FEISHU_APP_ID}' || fs.appId.trim() === '') {
      issues.push('飞书平台已启用但未配置 appId (platforms.feishu.appId)')
    }
    if (!fs.appSecret || fs.appSecret === '${FEISHU_APP_SECRET}' || fs.appSecret.trim() === '') {
      issues.push('飞书平台已启用但未配置 appSecret (platforms.feishu.appSecret)')
    }
  }

  return issues
}

/** 验证项目配置 */
function validateProjectConfig(config: AppConfig): string[] {
  const issues: string[] = []
  const { projects, platforms } = config

  if (!projects || projects.length === 0) {
    issues.push('没有配置任何项目 (projects 数组为空)')
    return issues
  }

  for (let i = 0; i < projects.length; i++) {
    const project = projects[i]

    if (!project.platform) {
      issues.push(`项目[${i}] 未指定平台 (platform)`)
    } else if (!['telegram', 'feishu'].includes(project.platform)) {
      issues.push(`项目[${i}] 平台 "${project.platform}" 无效，必须是 telegram 或 feishu`)
    } else {
      // 检查项目引用的平台是否已启用
      const platformConfig = platforms?.[project.platform as keyof typeof platforms]
      if (!platformConfig?.enabled) {
        issues.push(`项目[${i}] 引用了未启用的平台 "${project.platform}"`)
      }
    }

    if (!project.workDir) {
      issues.push(`项目[${i}] 未指定工作目录 (workDir)`)
    }
  }

  return issues
}

/** 验证 Agent 配置 */
function validateAgentConfig(config: AppConfig): string[] {
  const issues: string[] = []
  const { agent } = config

  if (!agent) {
    issues.push('缺少 Agent 配置 (agent)')
    return issues
  }

  // 验证权限模式
  const validModes: PermissionMode[] = ['default', 'acceptEdits', 'bypassPermissions', 'plan']
  if (agent.permissions?.defaultMode && !validModes.includes(agent.permissions.defaultMode)) {
    issues.push(`无效的权限模式 "${agent.permissions.defaultMode}"，必须是: ${validModes.join(', ')}`)
  }

  // 验证日志级别
  const validLogLevels = ['debug', 'info', 'warn', 'error']
  if (config.logLevel && !validLogLevels.includes(config.logLevel)) {
    issues.push(`无效的日志级别 "${config.logLevel}"，必须是: ${validLogLevels.join(', ')}`)
  }

  return issues
}

/** 验证完整配置 */
export function validateConfig(config: AppConfig): void {
  const issues: string[] = [
    ...validatePlatformConfig(config),
    ...validateProjectConfig(config),
    ...validateAgentConfig(config),
  ]

  if (issues.length > 0) {
    throw new ConfigValidationError(issues)
  }
}

/** 加载配置文件 */
export async function loadConfig(configPath?: string): Promise<AppConfig> {
  // 1. 先加载 Claude Code 设置
  const claudeSettings = await loadClaudeCodeSettings()

  if (claudeSettings) {
    // 应用环境变量
    applyClaudeCodeEnv(claudeSettings.env)
  }

  // 2. 加载项目配置文件（从 ~/.ptrs/ 目录加载，支持 .json 和 .jsonc）
  const basePath = configPath || resolve(homedir(), '.ptrs', 'config')
  const candidates = [`${basePath}.jsonc`, `${basePath}.json`, configPath].filter(Boolean) as string[]
  let projectConfig: Partial<AppConfig> = {}
  let loadedPath = ''

  for (const candidate of candidates) {
    try {
      await access(candidate)
      const content = await readFile(candidate, 'utf-8')
      const parsed = candidate.endsWith('.jsonc') ? parseJSONC(content) : JSON.parse(content)
      projectConfig = deepReplaceEnvVars(parsed) as Partial<AppConfig>
      loadedPath = candidate
      break
    } catch {
      continue
    }
  }

  if (loadedPath) {
    logger.info('Loaded project config', { path: loadedPath })
  } else {
    // 自动初始化配置文件
    const defaultPath = `${basePath}.jsonc`
    logger.info('Config not found, initializing...')
    await initConfigFile(defaultPath)
    // 重新加载刚创建的配置
    const content = await readFile(defaultPath, 'utf-8')
    projectConfig = deepReplaceEnvVars(parseJSONC(content)) as Partial<AppConfig>
    loadedPath = defaultPath
    logger.info('Loaded initialized config', { path: loadedPath })
  }

  // 3. 合并配置：项目配置 > Claude Code 设置 > 默认配置
  const claudeConfig = claudeSettings ? extractClaudeCodeConfig(claudeSettings) : {}

  // 4. 应用日志级别配置
  const logLevel = projectConfig.logLevel || 'info'
  logger.setLevel(logLevel)
  logger.info('Log level set', { level: logLevel })

  const finalConfig: AppConfig = {
    agent: {
      ...defaultConfig.agent,
      ...claudeConfig.agent,
      ...projectConfig.agent,
    },
    platforms: projectConfig.platforms || defaultConfig.platforms,
    projects: projectConfig.projects || defaultConfig.projects,
    logLevel,
  }

  // 5. 验证配置
  try {
    validateConfig(finalConfig)
    logger.info('Config validation passed')
  } catch (error) {
    if (error instanceof ConfigValidationError) {
      logger.error('Config validation failed', { issues: error.issues })
    }
    throw error
  }

  return finalConfig
}
