// InlineKeyboard 功能测试脚本
// 使用方法: npx tsx test-inline-keyboard.ts

import { TelegramPlatform } from './src/platforms/telegram.js'
import { logger, initLogger } from './src/utils/logger.js'
import type { PlatformMessage } from './src/core/types.js'
import { loadConfig } from './src/config/index.js'

// 初始化日志
initLogger({ level: 'debug' })

// 加载配置
const config = await loadConfig()
const token = config.platforms.telegram?.token

if (!token) {
  console.error('配置文件中未找到 Telegram token')
  process.exit(1)
}

// 测试用的 chat ID（你自己的 Telegram 用户 ID）
const testChatId = process.env.TEST_CHAT_ID

async function runTest() {
  console.log('=== InlineKeyboard 功能测试 ===\n')

  const platform = new TelegramPlatform({ token })

  // 先启动平台（非阻塞）
  const startPromise = platform.start(async (msg: PlatformMessage) => {
    logger.info('收到消息', { content: msg.content, userId: msg.userId })

    // 检查是否是回调消息
    if (msg.content.startsWith('[callback]')) {
      const callbackData = msg.content.replace('[callback]', '')
      logger.info('收到按钮点击', { callbackData })

      // 回复用户
      await platform.send(msg.chatId, `你点击了按钮: ${callbackData}`, {
        inlineKeyboard: [[{ text: '返回主菜单', callbackData: 'back_to_main' }]]
      })
      return
    }

    // 处理普通消息
    if (msg.content === 'test') {
      await sendTestMessages(platform, msg.chatId)
    } else {
      await platform.send(msg.chatId, '发送 "test" 开始测试 InlineKeyboard 功能')
    }
  })

  // 等待连接建立
  console.log('正在连接 Telegram...')
  await new Promise(resolve => setTimeout(resolve, 2000))

  console.log('Bot 已启动！')

  // 自动发送测试消息（如果提供了 chat ID）
  if (testChatId) {
    console.log('3 秒后自动发送测试消息到 chat ID:', testChatId)
    await new Promise(resolve => setTimeout(resolve, 3000))
    await sendTestMessages(platform, testChatId)
  } else {
    console.log('未设置 TEST_CHAT_ID，请手动向 Bot 发送 "test" 开始测试')
  }

  console.log('\n按 Ctrl+C 停止测试\n')

  // 保持运行
  await startPromise
}

async function sendTestMessages(platform: TelegramPlatform, chatId: string) {
  console.log('\n开始发送测试消息...')

  try {
    // 测试 1: 基础按钮
    console.log('1. 发送基础按钮...')
    await platform.send(chatId, '基础按钮测试:', {
      inlineKeyboard: [
        [
          { text: '按钮 1', callbackData: 'btn_1' },
          { text: '按钮 2', callbackData: 'btn_2' }
        ]
      ]
    })
    console.log('   ✓ 已发送')

    await new Promise(resolve => setTimeout(resolve, 1000))

    // 测试 2: 多行按钮
    console.log('2. 发送多行按钮...')
    await platform.send(chatId, '多行按钮测试:', {
      inlineKeyboard: [
        [{ text: '第一行', callbackData: 'row_1' }],
        [{ text: '第二行', callbackData: 'row_2' }],
        [{ text: '第三行', callbackData: 'row_3' }]
      ]
    })
    console.log('   ✓ 已发送')

    await new Promise(resolve => setTimeout(resolve, 1000))

    // 测试 3: URL 按钮
    console.log('3. 发送 URL 按钮...')
    await platform.send(chatId, 'URL 按钮测试:', {
      inlineKeyboard: [
        [
          { text: '打开 Google', url: 'https://google.com' },
          { text: '打开 GitHub', url: 'https://github.com' }
        ],
        [{ text: '回调按钮', callbackData: 'callback_btn' }]
      ]
    })
    console.log('   ✓ 已发送')

    await new Promise(resolve => setTimeout(resolve, 1000))

    // 测试 4: 混合按钮
    console.log('4. 发送混合按钮...')
    await platform.send(chatId, '混合按钮测试（2x2 网格）:', {
      inlineKeyboard: [
        [
          { text: '左上', callbackData: 'tl' },
          { text: '右上', callbackData: 'tr' }
        ],
        [
          { text: '左下', callbackData: 'bl' },
          { text: '右下', callbackData: 'br' }
        ]
      ]
    })
    console.log('   ✓ 已发送')

    await new Promise(resolve => setTimeout(resolve, 1000))

    // 测试 5: Markdown 格式 + 按钮
    console.log('5. 发送 Markdown + 按钮...')
    await platform.send(chatId, '*加粗文本* 和 _斜体文本_\n`代码`', {
      parseMode: 'Markdown',
      inlineKeyboard: [[{ text: '确认', callbackData: 'confirm' }]]
    })
    console.log('   ✓ 已发送')

    console.log('\n✅ 所有测试消息已发送！')
    console.log('请在 Telegram 中查看消息并点击按钮测试回调功能')
  } catch (error) {
    console.error('发送测试消息失败:', error)
  }
}

runTest().catch(err => {
  console.error('测试失败:', err)
  process.exit(1)
})
