// 配置加载

import { readFile, access } from 'fs/promises'
import { resolve } from 'path'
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
    logger.warn('Project config not found, using defaults')
  }

  // 3. 合并配置：项目配置 > Claude Code 设置 > 默认配置
  const claudeConfig = claudeSettings ? extractClaudeCodeConfig(claudeSettings) : {}

  // 4. 应用日志级别配置
  const logLevel = projectConfig.logLevel || 'info'
  logger.setLevel(logLevel)
  logger.info('Log level set', { level: logLevel })

  return {
    agent: {
      ...defaultConfig.agent,
      ...claudeConfig.agent,
      ...projectConfig.agent,
    },
    platforms: projectConfig.platforms || defaultConfig.platforms,
    projects: projectConfig.projects || defaultConfig.projects,
    logLevel,
  }
}
