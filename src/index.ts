// 主入口

import { loadConfig } from './config/index.js'
import { Engine } from './core/engine.js'
import { ClaudeAgent } from './agents/claude.js'
import { TelegramPlatform } from './platforms/telegram.js'
import { FeishuPlatform } from './platforms/feishu.js'
import { logger, initLogger } from './utils/logger.js'
import type { Platform } from './core/types.js'

async function main() {
  // 初始化日志（支持环境变量 CC_LOG_FILE, CC_LOG_LEVEL）
  initLogger({
    level: (process.env.CC_LOG_LEVEL as 'debug' | 'info' | 'warn' | 'error') || 'info',
  })

  logger.info('AI IM Bridge starting')

  // 加载配置（会自动读取 ~/.claude/settings.json）
  const config = await loadConfig()

  // 创建 Agent
  const agents = new Map()
  const claudeAgent = new ClaudeAgent({
    model: config.agent.model,
    permissionMode: config.agent.permissionMode,
    systemPrompt: config.agent.systemPrompt,
    settingSources: config.agent.settingSources,
    cwd: config.projects[0]?.workDir || process.cwd(),
  })
  agents.set('claude', claudeAgent)

  // 创建平台
  const platforms = new Map<string, Platform>()

  // Telegram 平台
  if (config.platforms.telegram?.enabled !== false && config.platforms.telegram?.token) {
    const telegram = new TelegramPlatform(config.platforms.telegram)
    platforms.set('telegram', telegram)
    logger.info('Telegram platform initialized')
  }

  // 飞书平台
  if (config.platforms.feishu?.enabled !== false && config.platforms.feishu?.appId) {
    const feishu = new FeishuPlatform(config.platforms.feishu)
    platforms.set('feishu', feishu)
    logger.info('Feishu platform initialized')
  }

  if (platforms.size === 0) {
    logger.error('No platforms configured. Please check config.json')
    process.exit(1)
  }

  // 创建引擎
  const engine = new Engine({ appConfig: config, agents, platforms })

  // 为支持卡片的平台设置数据提供者
  for (const [, platform] of platforms) {
    if (platform.setCardDataProvider) {
      platform.setCardDataProvider({
        getDirCardData: (chatId) => engine.getDirCardData(chatId),
        getStatusCardData: (chatId) => engine.getStatusCardData(chatId),
        getSessionListCardData: (chatId, page) => engine.getSessionListCardData(chatId, page),
        getSkillsCardData: (chatId) => engine.getSkillsCardData(chatId),
        getUsageCardData: (chatId) => engine.getUsageCardData(chatId),
      })
    }
  }

  // 启动所有平台
  const startPromises: Promise<void>[] = []
  for (const [name, platform] of platforms) {
    logger.info('Starting platform', { name })
    startPromises.push(
      platform.start(async (msg) => {
        await engine.handleMessage(msg)
      })
    )
  }

  await Promise.all(startPromises)
  logger.info('All platforms started', { count: platforms.size })

  // 优雅关闭
  const shutdown = async () => {
    logger.info('Shutting down...')
    for (const [, platform] of platforms) {
      if (platform.stop) await platform.stop()
    }
    logger.close()
    process.exit(0)
  }

  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch((err) => {
  logger.error('Fatal error', { error: String(err) })
  process.exit(1)
})
