// 主入口

import { loadConfig, ConfigValidationError } from './config/index.js'
import { Engine } from './core/engine.js'
import { ClaudeAgent } from './agents/claude.js'
import { TelegramPlatform } from './platforms/telegram.js'
import { FeishuPlatform } from './platforms/feishu.js'
import { logger, initLogger } from './utils/logger.js'
import type { Platform } from './core/types.js'

export default async function main() {
  // 初始化日志（支持环境变量 CC_LOG_FILE, CC_LOG_LEVEL）
  initLogger({
    level: (process.env.CC_LOG_LEVEL as 'debug' | 'info' | 'warn' | 'error') || 'info',
  })

  logger.info('PTRS starting')

  // 加载配置（会自动读取 ~/.claude/settings.json）
  const config = await loadConfig()

  // 创建 Agent
  const agents = new Map()
  const claudeAgent = new ClaudeAgent({
    model: config.agent.model,
    permissions: config.agent.permissions,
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

  // 注入 outbox 发送指令到 Agent 系统提示
  const outboxDir = engine.getOutboxDir().replace(/\\/g, '/')
  claudeAgent.appendSystemPrompt(
    `## 发送图片/文件给用户\n` +
    `当你需要向用户发送图片或文件时（例如生成的截图、导出的报告等），使用 Bash 工具执行以下命令：\n` +
    `- 发送图片: echo '{"image":"/absolute/path/to/image.png"}' > ${outboxDir}/$(date +%s%N).json\n` +
    `- 发送文件: echo '{"file":"/absolute/path/to/file.pdf"}' > ${outboxDir}/$(date +%s%N).json\n` +
    `- 带说明文字: echo '{"image":"/path/to/img.png","caption":"说明文字"}' > ${outboxDir}/$(date +%s%N).json\n` +
    `注意：路径必须是绝对路径，文件必须存在。系统会自动将文件发送到用户所在的聊天窗口。`
  )

  // 为支持卡片的平台设置数据提供者
  for (const [, platform] of platforms) {
    if (platform.setCardDataProvider) {
      platform.setCardDataProvider({
        getDirCardData: (chatId) => engine.getDirCardData(chatId),
        getStatusCardData: (chatId) => engine.getStatusCardData(chatId),
        getSessionListCardData: (chatId, page) => engine.getSessionListCardData(chatId, page),
        getSkillsCardData: (chatId) => engine.getSkillsCardData(chatId),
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
    engine.shutdown()
    const stopPromises: Promise<void>[] = []
    for (const [, platform] of platforms) {
      if (platform.stop) {
        stopPromises.push(platform.stop())
      }
    }
    await Promise.all(stopPromises)
    logger.close()
    process.exit(0)
  }

  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

// 直接运行时启动（非 cli.ts import 时）
const isCli = process.argv[1]?.replace(/\\/g, '/').endsWith('/cli.js')
  || process.argv[1]?.replace(/\\/g, '/').endsWith('/cli.ts')
if (!isCli) {
  main().catch((err) => {
    if (err instanceof ConfigValidationError) {
      logger.error('配置验证失败，请检查 ~/.ptrs/config.jsonc 文件:')
      err.issues.forEach((issue, i) => {
        console.error(`  ${i + 1}. ${issue}`)
      })
      console.error('\n提示: 您可以删除配置文件重新生成默认配置，或根据上述错误修改配置')
    } else {
      logger.error('Fatal error', { error: String(err) })
    }
    process.exit(1)
  })
}
