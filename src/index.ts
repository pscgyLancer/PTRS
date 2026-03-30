// 主入口

import { loadConfig } from './config/index.js'
import { Engine } from './core/engine.js'
import { ClaudeAgent } from './agents/claude.js'
import { TelegramPlatform } from './platforms/telegram.js'
import { FeishuPlatform } from './platforms/feishu.js'
import type { Platform } from './core/types.js'

async function main() {
  console.log('🚀 AI IM Bridge starting...')

  // 加载配置
  const config = await loadConfig()
  console.log('📁 Config loaded')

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
  console.log('🤖 Claude Agent initialized')

  // 创建平台
  const platforms = new Map<string, Platform>()

  // Telegram 平台
  if (config.platforms.telegram?.enabled !== false && config.platforms.telegram?.token) {
    const telegram = new TelegramPlatform(config.platforms.telegram)
    platforms.set('telegram', telegram)
    console.log('📱 Telegram platform initialized')
  }

  // 飞书平台
  if (config.platforms.feishu?.enabled !== false && config.platforms.feishu?.appId) {
    const feishu = new FeishuPlatform(config.platforms.feishu)
    platforms.set('feishu', feishu)
    console.log('📘 Feishu platform initialized')
  }

  if (platforms.size === 0) {
    console.error('❌ No platforms configured. Please check config.json')
    process.exit(1)
  }

  // 创建引擎
  const engine = new Engine({
    appConfig: config,
    agents,
    platforms,
  })

  // 启动所有平台
  const startPromises: Promise<void>[] = []

  for (const [name, platform] of platforms) {
    startPromises.push(
      platform.start(async (msg) => {
        await engine.handleMessage(msg)
      })
    )
  }

  await Promise.all(startPromises)
  console.log('✅ All platforms started')

  // 优雅关闭
  const shutdown = async () => {
    console.log('\n🛑 Shutting down...')
    for (const [, platform] of platforms) {
      if (platform.stop) {
        await platform.stop()
      }
    }
    process.exit(0)
  }

  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch((err) => {
  console.error('Fatal error:', err)
  process.exit(1)
})
