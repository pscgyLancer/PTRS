import { request } from 'http'
import { readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

interface SendRequest {
  message?: string
  images?: Array<{ data: string; fileName: string; mimeType: string }>
  files?: Array<{ data: string; fileName: string; mimeType: string }>
  targetChat?: { platform: string; chatId: string }
}

function sendHttp(port: number, body: SendRequest): Promise<{ status: number; data: string }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body)
    const req = request({
      hostname: '127.0.0.1',
      port,
      path: '/send',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({
        status: res.statusCode || 0,
        data: Buffer.concat(chunks).toString()
      }))
    })
    req.on('error', reject)
    req.end(payload)
  })
}

async function main() {
  // 检查 ptrs 是否运行
  const portFile = join(homedir(), '.ptrs', 'api.port')
  if (!existsSync(portFile)) {
    console.error('❌ ptrs 服务未运行，请先启动: npm start')
    process.exit(1)
  }

  const port = parseInt(readFileSync(portFile, 'utf-8').trim(), 10)
  console.log(`✓ 发现 ptrs 服务运行在端口 ${port}\n`)

  // 配置目标聊天
  // 请修改为你的 Telegram Chat ID
  // 获取方法: 向 Bot 发送消息，然后访问 https://api.telegram.org/bot<TOKEN>/getUpdates
  const chatId = process.env.TEST_CHAT_ID || 'YOUR_CHAT_ID_HERE'

  if (chatId === 'YOUR_CHAT_ID_HERE') {
    console.log('⚠️  请设置 TEST_CHAT_ID 环境变量或修改脚本中的 chatId')
    console.log('   获取 Chat ID 方法:')
    console.log('   1. 向你的 Bot 发送一条消息')
    console.log('   2. 访问 https://api.telegram.org/bot<你的Token>/getUpdates')
    console.log('   3. 在返回的 JSON 中找到 chat.id 字段\n')
  }

  // 示例 1: 发送纯文本消息
  console.log('📨 示例 1: 发送纯文本消息')
  try {
    const res1 = await sendHttp(port, {
      message: '👋 你好！这是一条来自 ptrs 的测试消息。\n\n发送时间: ' + new Date().toLocaleString('zh-CN'),
      targetChat: { platform: 'telegram', chatId }
    })
    console.log(`   状态: ${res1.status}`)
    console.log(`   响应: ${res1.data}\n`)
  } catch (error) {
    console.error('   发送失败:', error)
  }

  // 示例 2: 发送 Markdown 格式消息
  console.log('📨 示例 2: 发送 Markdown 格式消息')
  try {
    const res2 = await sendHttp(port, {
      message: '*粗体文本* _斜体文本_ \`代码\`\n\n[链接](https://github.com)',
      targetChat: { platform: 'telegram', chatId }
    })
    console.log(`   状态: ${res2.status}`)
    console.log(`   响应: ${res2.data}\n`)
  } catch (error) {
    console.error('   发送失败:', error)
  }

  console.log('✅ 演示完成！')
}

main().catch(err => {
  console.error('错误:', err)
  process.exit(1)
})
