#!/usr/bin/env node

import { readFileSync, existsSync } from 'fs'
import { join, extname } from 'path'
import { homedir } from 'os'
import { request } from 'http'
import { ConfigValidationError } from './config/index.js'

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg'])

interface SendRequest {
  message?: string
  images?: Array<{ data: string; fileName: string; mimeType: string }>
  files?: Array<{ data: string; fileName: string; mimeType: string }>
  targetChat?: { platform: string; chatId: string }
}

function getMimeType(ext: string): string {
  const map: Record<string, string> = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
    '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.txt': 'text/plain',
    '.zip': 'application/zip', '.json': 'application/json',
  }
  return map[ext] || 'application/octet-stream'
}

function printUsage(): void {
  console.log(`Usage:
  ptrs [start]                 启动服务
  ptrs send [options] [message]
    --image <path>             发送图片（可多次）
    --file <path>              发送文件（可多次）
    --caption <text>           图片/文件说明文字
    --platform <name>          指定平台（如 telegram、feishu）
    --chat-id <id>             指定聊天ID
    --stdin                    从 stdin 读取消息
  ptrs weixin setup [options]  扫码登录获取 ilink bot token
    --api-url <url>            ilink API 地址（默认 https://ilinkai.weixin.qq.com）
    --proxy <url>              HTTP 代理（仅扫码阶段）
    --qr-image <path>          将二维码保存为 PNG
    --timeout <seconds>        扫码超时秒数（默认 480）
    --route-tag <tag>          可选 SKRouteTag 请求头
    --bot-type <type>          get_bot_qrcode 的 bot_type（默认 3）
    --debug                    打印 HTTP 调试信息`)
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString('utf-8')
}

function sendHttp(port: number, body: SendRequest): Promise<{ status: number; data: string }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body)
    const req = request({
      hostname: '127.0.0.1', port, path: '/send', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode || 0, data: Buffer.concat(chunks).toString() }))
    })
    req.on('error', reject)
    req.end(payload)
  })
}

function fileToEntry(filePath: string): { data: string; fileName: string; mimeType: string } {
  if (!existsSync(filePath)) {
    console.error(`文件不存在: ${filePath}`)
    process.exit(1)
  }
  const data = readFileSync(filePath).toString('base64')
  const fileName = filePath.replace(/\\/g, '/').split('/').pop() || 'file'
  const mimeType = getMimeType(extname(filePath).toLowerCase())
  return { data, fileName, mimeType }
}

async function handleSend(args: string[]): Promise<void> {
  // 先检查 help
  if (args.includes('--help') || args.includes('-h')) {
    printUsage()
    process.exit(0)
  }

  const portFile = join(homedir(), '.ptrs', 'api.port')
  if (!existsSync(portFile)) {
    console.error('ptrs is not running')
    process.exit(1)
  }
  const port = parseInt(readFileSync(portFile, 'utf-8').trim(), 10)

  const body: SendRequest = {}
  const images: SendRequest['images'] = []
  const files: SendRequest['files'] = []
  const messageParts: string[] = []
  let useStdin = false
  let platform: string | undefined
  let chatId: string | undefined
  let caption: string | undefined

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--image' && i + 1 < args.length) {
      const entry = fileToEntry(args[++i])
      images.push(entry)
    } else if (arg === '--file' && i + 1 < args.length) {
      // --file 强制以文档方式发送（sendDocument），不按扩展名归类
      // 这样可绕过 Telegram 对 photo 尺寸的限制（PHOTO_INVALID_DIMENSIONS）
      const entry = fileToEntry(args[++i])
      files.push(entry)
    } else if (arg === '--stdin') {
      useStdin = true
    } else if (arg === '--platform' && i + 1 < args.length) {
      platform = args[++i]
    } else if (arg === '--chat-id' && i + 1 < args.length) {
      chatId = args[++i]
    } else if ((arg === '--caption' || arg === '-caption') && i + 1 < args.length) {
      caption = args[++i]
    } else {
      messageParts.push(arg)
    }
  }

  if (useStdin) {
    messageParts.push(await readStdin())
  }

  // 优先使用 caption，否则使用 messageParts
  const message = caption || messageParts.join(' ').trim()
  if (message) body.message = message
  if (images.length) body.images = images
  if (files.length) body.files = files
  if (platform && chatId) {
    body.targetChat = { platform, chatId }
  }

  if (!body.message && !body.images && !body.files) {
    console.error('请提供消息内容、图片或文件')
    process.exit(1)
  }

  try {
    const res = await sendHttp(port, body)
    const json = JSON.parse(res.data)
    if (res.status === 200 && json.ok) {
      console.log('已发送')
    } else {
      console.error(`发送失败: ${json.error || res.data}`)
      process.exit(1)
    }
  } catch (e) {
    console.error(`连接失败: ${e}`)
    process.exit(1)
  }
}

async function handleWeixinSetup(args: string[]): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    printUsage()
    process.exit(0)
  }

  const opts: {
    apiUrl?: string
    proxy?: string
    qrImage?: string
    timeoutSec?: number
    routeTag?: string
    botType?: string
    debug?: boolean
  } = {}

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--api-url' && i + 1 < args.length) opts.apiUrl = args[++i]
    else if (arg === '--proxy' && i + 1 < args.length) opts.proxy = args[++i]
    else if (arg === '--qr-image' && i + 1 < args.length) opts.qrImage = args[++i]
    else if (arg === '--timeout' && i + 1 < args.length) opts.timeoutSec = parseInt(args[++i], 10)
    else if (arg === '--route-tag' && i + 1 < args.length) opts.routeTag = args[++i]
    else if (arg === '--bot-type' && i + 1 < args.length) opts.botType = args[++i]
    else if (arg === '--debug') opts.debug = true
    else {
      console.error(`未知参数: ${arg}`)
      process.exit(1)
    }
  }

  const { runQRLogin, renderConfigSnippet } = await import('./platforms/weixin/setup.js')
  try {
    const result = await runQRLogin(opts)
    console.log('')
    console.log('=== ilink Bot Token ===')
    console.log(result.botToken)
    console.log('========================')
    console.log('')
    console.log(`ilink_bot_id : ${result.ilinkBotId}`)
    console.log(`baseUrl      : ${result.baseUrl}`)
    if (result.ilinkUserId) console.log(`ilink_user_id: ${result.ilinkUserId}`)
    console.log('')
    console.log('请将以下片段复制到 ~/.ptrs/config.jsonc 的 platforms 中：')
    console.log('')
    console.log(renderConfigSnippet(result))
    console.log('')
    console.log('提示: 启动 ptrs 后，先用允许的微信号给机器人发一条消息，完成 context_token 关联。')
  } catch (err) {
    console.error(`扫码登录失败: ${(err as Error).message}`)
    console.error('提示: 若你已有 token，可直接写入 ~/.ptrs/config.jsonc 的 platforms.weixin.token。')
    process.exit(1)
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const subcommand = args[0]

  if (subcommand === 'send') {
    await handleSend(args.slice(1))
  } else if (subcommand === 'weixin') {
    const sub = args[1]
    if (sub === 'setup') {
      await handleWeixinSetup(args.slice(2))
    } else {
      console.error(`未知的 weixin 子命令: ${sub || '(空)'}\n`)
      printUsage()
      process.exit(1)
    }
  } else if (subcommand === '--help' || subcommand === '-h') {
    printUsage()
  } else {
    // 无子命令 或 start → 启动服务
    const { default: startServer } = await import('./index.js')
    await startServer()
  }
}

main().catch((err) => {
  if (err instanceof ConfigValidationError) {
    console.error('配置验证失败，请检查 ~/.ptrs/config.jsonc 文件:')
    err.issues.forEach((issue, i) => {
      console.error(`  ${i + 1}. ${issue}`)
    })
    console.error('\n提示: 您可以删除配置文件重新生成默认配置，或根据上述错误修改配置')
  } else {
    console.error(err)
  }
  process.exit(1)
})
