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
    defaultMode?: string
  }
  [key: string]: unknown
}

/** 默认配置 */
const defaultConfig: AppConfig = {
  agent: {
    model: 'claude-sonnet-4-20250514',
    permissionMode: 'acceptEdits',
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

  // 提取权限模式
  if (settings.permissions?.defaultMode) {
    const modeMap: Record<string, PermissionMode> = {
      'default': 'default',
      'acceptEdits': 'acceptEdits',
      'bypassPermissions': 'bypassPermissions',
      'plan': 'plan',
    }
    const mode = modeMap[settings.permissions.defaultMode]
    if (mode) {
      config.agent = { permissionMode: mode }
      logger.debug('Extracted permission mode', { mode })
    }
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

/** 加载配置文件 */
export async function loadConfig(configPath?: string): Promise<AppConfig> {
  // 1. 先加载 Claude Code 设置
  const claudeSettings = await loadClaudeCodeSettings()

  if (claudeSettings) {
    // 应用环境变量
    applyClaudeCodeEnv(claudeSettings.env)
  }

  // 2. 加载项目配置文件
  const path = configPath || resolve(process.cwd(), 'config.json')
  let projectConfig: Partial<AppConfig> = {}

  try {
    await access(path)
    const content = await readFile(path, 'utf-8')
    const parsed = JSON.parse(content)
    projectConfig = deepReplaceEnvVars(parsed) as Partial<AppConfig>
    logger.info('Loaded project config', { path })
  } catch {
    logger.debug('Project config not found, using defaults', { path })
  }

  // 3. 合并配置：项目配置 > Claude Code 设置 > 默认配置
  const claudeConfig = claudeSettings ? extractClaudeCodeConfig(claudeSettings) : {}

  return {
    agent: {
      ...defaultConfig.agent,
      ...claudeConfig.agent,
      ...projectConfig.agent,
    },
    platforms: projectConfig.platforms || defaultConfig.platforms,
    projects: projectConfig.projects || defaultConfig.projects,
  }
}
