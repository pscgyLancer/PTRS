// 配置加载

import { readFile, access, mkdir, writeFile, cp } from 'fs/promises'
import { resolve, dirname } from 'path'
import { homedir } from 'os'
import { fileURLToPath } from 'url'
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
  ui: {
    streaming: { enabled: true, intervalMs: 200 },
    footer: { enabled: true, status: true, elapsed: true, model: true, workDir: true, cost: true },
    thinking: { enabled: true, collapsible: true, maxLength: 1500 },
    toolSummary: { enabled: true, collapsible: true, maxTools: 8, maxInputLength: 1200, maxOutputLength: 1200 },
  },
}

/** 获取示例配置文件路径 */
function getExampleConfigPath(): string {
  // 获取当前模块目录
  const currentDir = dirname(fileURLToPath(import.meta.url))
  // 示例配置在包根目录（dist 的上级目录）
  return resolve(currentDir, '..', '..', 'config.example.jsonc')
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

/** Codex 认证信息 */
export interface CodexAuthInfo {
  accessToken?: string
  accountId?: string
  email?: string
  openaiApiKey?: string
}

/** 获取 Codex 主目录 */
function getCodexHome(): string {
  return process.env.CODEX_HOME || resolve(homedir(), '.codex')
}

/** 加载 Codex 认证信息 (~/.codex/auth.json) */
export async function loadCodexAuth(): Promise<CodexAuthInfo | null> {
  const authPath = resolve(getCodexHome(), 'auth.json')
  try {
    await access(authPath)
  } catch {
    logger.debug('Codex auth.json not found', { path: authPath })
    return null
  }

  try {
    const content = await readFile(authPath, 'utf-8')
    const data = JSON.parse(content) as {
      OPENAI_API_KEY?: string
      tokens?: { access_token?: string; account_id?: string; id_token?: string }
    }

    const info: CodexAuthInfo = {
      openaiApiKey: data.OPENAI_API_KEY,
      accessToken: data.tokens?.access_token,
      accountId: data.tokens?.account_id,
    }

    // 尝试从 id_token (JWT) 解析 email
    if (data.tokens?.id_token) {
      try {
        const parts = data.tokens.id_token.split('.')
        if (parts.length === 3) {
          const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf-8'))
          info.email = payload.email || payload['https://api.openai.com/profile']?.email
        }
      } catch {
        // ignore
      }
    }

    logger.info('Loaded Codex auth', { path: authPath, hasApiKey: !!info.openaiApiKey, hasToken: !!info.accessToken })
    return info
  } catch (error) {
    logger.error('Failed to parse Codex auth.json', { error: String(error) })
    return null
  }
}

/** 简单 TOML 解析：提取顶层键值对和 [section] 段 */
function parseSimpleToml(content: string): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  let currentSection: Record<string, unknown> = result
  let currentSectionPath: string[] = []

  const lines = content.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line || line.startsWith('#')) continue

    // [section] 或 [section.sub]
    const sectionMatch = line.match(/^\[([^\]]+)\]$/)
    if (sectionMatch) {
      const path = sectionMatch[1].split('.').map(p => p.trim())
      currentSectionPath = path
      let ptr = result
      for (const key of path) {
        if (!ptr[key] || typeof ptr[key] !== 'object') {
          ptr[key] = {}
        }
        ptr = ptr[key] as Record<string, unknown>
      }
      currentSection = ptr
      continue
    }

    // key = value
    const kvMatch = line.match(/^([\w_-]+)\s*=\s*(.+)$/)
    if (kvMatch) {
      const key = kvMatch[1]
      let rawValue = kvMatch[2].trim()

      // 处理多行数组 (起始 [ 但未闭合)
      if (rawValue.startsWith('[') && !rawValue.endsWith(']')) {
        while (++i < lines.length) {
          rawValue += ' ' + lines[i].trim()
          if (lines[i].trim().endsWith(']')) break
        }
      }

      currentSection[key] = parseTomlValue(rawValue)
    }
  }

  return result
}

/** 解析 TOML 值 */
function parseTomlValue(raw: string): unknown {
  raw = raw.trim()
  // 移除行尾注释
  const commentIdx = findTomlCommentIndex(raw)
  if (commentIdx >= 0) raw = raw.substring(0, commentIdx).trim()

  // 字符串
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1)
  }
  // 布尔
  if (raw === 'true') return true
  if (raw === 'false') return false
  // 数字
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw)
  // 数组
  if (raw.startsWith('[') && raw.endsWith(']')) {
    const inner = raw.slice(1, -1).trim()
    if (!inner) return []
    return inner.split(',').map(s => parseTomlValue(s.trim())).filter(v => v !== '')
  }
  return raw
}

/** 找到 TOML 值之后的 # 注释位置（跳过字符串内的 #） */
function findTomlCommentIndex(s: string): number {
  let inString = false
  let quote = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (inString) {
      if (ch === quote && s[i - 1] !== '\\') inString = false
    } else {
      if (ch === '"' || ch === "'") { inString = true; quote = ch }
      else if (ch === '#') return i
    }
  }
  return -1
}

/** 从 ~/.codex/config.toml 提取 ptrs 配置 */
async function loadCodexConfigToml(): Promise<Partial<AppConfig> | null> {
  const configPath = resolve(getCodexHome(), 'config.toml')
  try {
    await access(configPath)
  } catch {
    logger.debug('Codex config.toml not found', { path: configPath })
    return null
  }

  try {
    const content = await readFile(configPath, 'utf-8')
    const toml = parseSimpleToml(content)
    logger.info('Loaded Codex config.toml', { path: configPath })

    const result: Partial<AppConfig> = { agent: {}, codex: {} }

    // 顶层: model
    if (typeof toml.model === 'string') {
      result.agent!.model = toml.model
      result.codex!.model = toml.model
    }

    // 顶层: model_reasoning_effort
    if (typeof toml.model_reasoning_effort === 'string') {
      result.codex!.reasoningEffort = toml.model_reasoning_effort
    }

    // 顶层: approval_policy + sandbox → mode
    const approval = toml.approval_policy as string | undefined
    const sandbox = toml.sandbox_mode as string | undefined || toml.sandbox as string | undefined
    if (approval === 'never') {
      if (sandbox === 'danger-full-access') {
        result.codex!.mode = 'yolo'
      } else if (sandbox === 'workspace-write') {
        result.codex!.mode = 'full-auto'
      } else {
        result.codex!.mode = 'full-auto'
      }
    } else if (approval === 'on-request' || approval === 'untrusted' || approval === 'on-failure') {
      result.codex!.mode = 'suggest'
    }

    return result
  } catch (error) {
    logger.error('Failed to parse Codex config.toml', { error: String(error) })
    return null
  }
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

    // 从示例配置文件复制
    const examplePath = getExampleConfigPath()
    try {
      await access(examplePath)
      await cp(examplePath, configPath)
      logger.info('Copied example config file', { from: examplePath, to: configPath })
    } catch {
      // 示例文件不存在，回退到写入默认内容
      logger.warn('Example config not found, using fallback', { path: examplePath })
      await writeFile(configPath, JSON.stringify(defaultConfig, null, 2), 'utf-8')
      logger.info('Created default config file', { path: configPath })
    }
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
    issues.push('没有启用任何平台 (platforms.telegram.enabled / platforms.feishu.enabled / platforms.weixin.enabled)')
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

  // 验证微信（个人）配置
  if (platforms?.weixin?.enabled) {
    const wx = platforms.weixin
    if (!wx.token || wx.token === '${WEIXIN_TOKEN}' || wx.token.trim() === '') {
      issues.push('微信平台已启用但未配置 token (platforms.weixin.token)')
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
    } else if (!['telegram', 'feishu', 'weixin'].includes(project.platform)) {
      issues.push(`项目[${i}] 平台 "${project.platform}" 无效，必须是 telegram、feishu 或 weixin`)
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
  // Codex 模式下跳过 Claude Code 设置合并（避免冲突），改为加载 Codex 配置
  const isCodex = projectConfig.agentType === 'codex'
  const claudeConfig = (!isCodex && claudeSettings) ? extractClaudeCodeConfig(claudeSettings) : {}

  // Codex 模式下加载 ~/.codex/config.toml 和 auth.json
  let codexTomlConfig: Partial<AppConfig> | null = null
  let codexAuth: CodexAuthInfo | null = null
  if (isCodex) {
    codexTomlConfig = await loadCodexConfigToml()
    codexAuth = await loadCodexAuth()
    // 应用 OPENAI_API_KEY 到环境（若 auth.json 有且环境无）
    if (codexAuth?.openaiApiKey && !process.env.OPENAI_API_KEY) {
      process.env.OPENAI_API_KEY = codexAuth.openaiApiKey
      logger.info('Applied OPENAI_API_KEY from codex auth.json')
    }
  }

  // 4. 应用日志级别配置
  const logLevel = projectConfig.logLevel || 'info'
  logger.setLevel(logLevel)
  logger.info('Log level set', { level: logLevel })

  // 合并 agent：默认 < claude(非codex) < codexToml < projectConfig
  // 合并 codex：codexToml < projectConfig
  // 合并 ui：默认 < projectConfig（深合并三个子段）
  const mergedUi = {
    streaming: { ...defaultConfig.ui!.streaming, ...projectConfig.ui?.streaming },
    footer: { ...defaultConfig.ui!.footer, ...projectConfig.ui?.footer },
    thinking: { ...defaultConfig.ui!.thinking, ...projectConfig.ui?.thinking },
    toolSummary: { ...defaultConfig.ui!.toolSummary, ...projectConfig.ui?.toolSummary },
  }
  const finalConfig: AppConfig = {
    agentType: projectConfig.agentType || defaultConfig.agentType,
    agent: {
      ...defaultConfig.agent,
      ...claudeConfig.agent,
      ...codexTomlConfig?.agent,
      ...projectConfig.agent,
    },
    claude: projectConfig.claude,
    codex: {
      ...codexTomlConfig?.codex,
      ...projectConfig.codex,
    },
    platforms: projectConfig.platforms || defaultConfig.platforms,
    projects: projectConfig.projects || defaultConfig.projects,
    ui: mergedUi,
    logLevel,
  }

  // 存储 Codex 认证到全局（供 agent 和 /whoami 使用）
  if (codexAuth) {
    ;(finalConfig as AppConfig & { _codexAuth?: CodexAuthInfo })._codexAuth = codexAuth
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
