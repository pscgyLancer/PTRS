// 主入口

import { loadConfig, ConfigValidationError } from './config/index.js'
import { Engine } from './core/engine.js'
import { ClaudeAgent } from './agents/claude.js'
import { CodexAgent } from './agents/codex.js'
import { TelegramPlatform } from './platforms/telegram.js'
import { FeishuPlatform } from './platforms/feishu.js'
import { WeixinPlatform } from './platforms/weixin/index.js'
import { logger, initLogger } from './utils/logger.js'
import type { Agent, Platform } from './core/types.js'

export default async function main() {
  // 初始化日志（支持环境变量 CC_LOG_FILE, CC_LOG_LEVEL）
  initLogger({
    level: (process.env.CC_LOG_LEVEL as 'debug' | 'info' | 'warn' | 'error') || 'info',
  })

  logger.info('PTRS starting')

  // 加载配置（会自动读取 ~/.claude/settings.json）
  const config = await loadConfig()

  // 创建 Agent（同时注册 claude 和 codex，通过 /agent 命令运行时切换）
  const agents = new Map<string, Agent>()
  const agentType = config.agentType || 'claude'
  const workDir = config.projects[0]?.workDir || process.cwd()

  // 始终注册 Claude Agent
  const claudeAgent = new ClaudeAgent({
    model: config.agent.model,
    permissions: config.agent.permissions,
    systemPrompt: config.agent.systemPrompt,
    settingSources: config.agent.settingSources,
    cwd: workDir,
    thinking: config.claude?.thinking,
  })
  agents.set('claude', claudeAgent)

  // 始终注册 Codex Agent
  const codexAgent = new CodexAgent({
    model: config.codex?.model || (agentType === 'codex' ? config.agent.model : undefined),
    mode: (config.codex?.mode || 'full-auto') as any,
    reasoningEffort: config.codex?.reasoningEffort,
    cwd: workDir,
  })
  agents.set('codex', codexAgent)

  logger.info('Agents registered', { primary: agentType, all: Array.from(agents.keys()) })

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

  // 微信（个人，ilink bot）平台
  if (config.platforms.weixin?.enabled !== false && config.platforms.weixin?.token) {
    const weixin = new WeixinPlatform(config.platforms.weixin)
    platforms.set('weixin', weixin)
    logger.info('Weixin platform initialized')
  }

  if (platforms.size === 0) {
    logger.error('No platforms configured. Please check config.json')
    process.exit(1)
  }

  // 创建引擎
  const engine = new Engine({ appConfig: config, agents, platforms })
  const outboxDir = engine.getOutboxDir().replace(/\\/g, '/')

  // 注入 outbox 发送指令到 Claude Agent 系统提示
  claudeAgent.appendSystemPrompt(
    `## 发送图片/文件给用户\n` +
    `当你需要向用户发送图片或文件时（例如生成的截图、导出的报告等），**必须使用 ptrs CLI 命令**：\n` +
    `\n` +
    `**基本用法**（发送到当前对话）：\n` +
    `- 发送图片: ptrs send --image "/absolute/path/to/image.png"\n` +
    `- 发送文件: ptrs send --file "/absolute/path/to/file.pdf"\n` +
    `- 带说明: ptrs send --image "/path/to/img.png" -caption "说明文字"\n` +
    `\n` +
    `**指定目标对话**（多平台/多topic场景）：\n` +
    `- ptrs send --image "/path/to/img.png" --platform $PTRS_PLATFORM --chat-id $PTRS_CHAT_ID\n` +
    `\n` +
    `**重要**：\n` +
    `- 路径必须是绝对路径，文件必须存在\n` +
    `- 环境变量 PTRS_PLATFORM 和 PTRS_CHAT_ID 可用于指定目标对话`
  )

  // 为支持卡片的平台设置数据提供者
  for (const [, platform] of platforms) {
    if (platform.setCardDataProvider) {
      platform.setCardDataProvider({
        getDirCardData: (chatId) => engine.getDirCardData(chatId),
        getStatusCardData: (chatId) => engine.getStatusCardData(chatId),
        getSessionListCardData: (chatId, page) => engine.getSessionListCardData(chatId, page),
        getSkillsCardData: (chatId) => engine.getSkillsCardData(chatId),
        getMcpCardData: (chatId) => engine.getMcpCardData(chatId),
      })
    }
  }

  // 启动所有平台
  const startPromises: Promise<void>[] = []
  for (const [name, platform] of platforms) {
    logger.info('Starting platform', { name })
    startPromises.push(
      platform.start(async (msg) => {
        // 走入站聚合层：等待短窗口内连续到达的图片/文字合并为一条消息，
        // 解决"图文必须分开发"导致的多张图片只识别第一张的问题
        await engine.enqueueIncoming(msg)
      })
    )
  }

  await Promise.all(startPromises)
  logger.info('All platforms started', { count: platforms.size })

  // 注册动态命令（skills + MCP）到平台菜单
  await engine.registerPlatformCommands()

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
