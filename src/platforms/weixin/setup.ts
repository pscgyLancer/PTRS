// 微信 ilink bot 扫码登录流程
// 对应 cc-connect/cmd/cc-connect/weixin.go runWeixinQRLoginFlow

import { writeFile } from 'fs/promises'
import { ProxyAgent, type Dispatcher } from 'undici'
import QRCode from 'qrcode'

const DEFAULT_API_BASE_URL = 'https://ilinkai.weixin.qq.com'
const DEFAULT_BOT_TYPE = '3'
const QR_POLL_TIMEOUT_MS = 35_000
const MAX_QR_REFRESH = 3

interface BotQRResponse {
  qrcode: string
  qrcode_img_content: string
}

interface QRStatusResponse {
  status: string
  bot_token?: string
  ilink_bot_id?: string
  baseurl?: string
  ilink_user_id?: string
}

export interface SetupOptions {
  apiUrl?: string
  proxy?: string
  qrImage?: string
  timeoutSec?: number
  routeTag?: string
  botType?: string
  debug?: boolean
}

export interface SetupResult {
  botToken: string
  ilinkBotId: string
  baseUrl: string
  ilinkUserId: string
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max) + '…'
}

async function httpGetJson<T>(
  url: string,
  routeTag: string,
  dispatcher: Dispatcher | undefined,
  extraHeaders: Record<string, string>,
  timeoutMs: number,
  debug: boolean,
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const headers: Record<string, string> = { ...extraHeaders }
  if (routeTag) headers['SKRouteTag'] = routeTag
  try {
    const init: RequestInit & { dispatcher?: Dispatcher } = {
      method: 'GET',
      headers,
      signal: controller.signal,
    }
    if (dispatcher) init.dispatcher = dispatcher
    const resp = await fetch(url, init as RequestInit)
    const text = await resp.text()
    if (debug) {
      process.stderr.write(`[debug] GET ${url} -> ${resp.status} ${truncate(text.trim(), 200)}\n`)
    }
    if (resp.status !== 200) {
      throw new Error(`http ${resp.status}: ${truncate(text, 256)}`)
    }
    return JSON.parse(text) as T
  } finally {
    clearTimeout(timer)
  }
}

async function fetchBotQRCode(
  apiBase: string,
  botType: string,
  routeTag: string,
  dispatcher: Dispatcher | undefined,
  debug: boolean,
): Promise<BotQRResponse> {
  const u = new URL('ilink/bot/get_bot_qrcode', apiBase.replace(/\/+$/, '') + '/')
  u.searchParams.set('bot_type', botType)
  try {
    return await httpGetJson<BotQRResponse>(u.toString(), routeTag, dispatcher, {}, QR_POLL_TIMEOUT_MS + 5_000, debug)
  } catch (err) {
    throw new Error(`get_bot_qrcode: ${(err as Error).message}`)
  }
}

async function pollQRStatus(
  apiBase: string,
  qrKey: string,
  routeTag: string,
  dispatcher: Dispatcher | undefined,
  debug: boolean,
): Promise<QRStatusResponse> {
  const u = new URL('ilink/bot/get_qrcode_status', apiBase.replace(/\/+$/, '') + '/')
  u.searchParams.set('qrcode', qrKey)
  try {
    return await httpGetJson<QRStatusResponse>(
      u.toString(),
      routeTag,
      dispatcher,
      { 'iLink-App-ClientVersion': '1' },
      QR_POLL_TIMEOUT_MS + 5_000,
      debug,
    )
  } catch (err) {
    const msg = (err as Error).message || ''
    // 长轮询超时视为 wait
    if (msg.includes('aborted') || msg.includes('AbortError')) {
      return { status: 'wait' }
    }
    throw new Error(`get_qrcode_status: ${msg}`)
  }
}

async function printTerminalQR(text: string): Promise<void> {
  try {
    const ascii = await QRCode.toString(text, { type: 'terminal', small: true })
    process.stdout.write('\n' + ascii + '\n')
  } catch (err) {
    process.stderr.write(`Warning: 无法生成终端二维码: ${(err as Error).message}\n`)
  }
}

async function saveQRImage(text: string, path: string): Promise<void> {
  // 用 toBuffer 而非 toFile，避免依赖 toFile 的 fs 适配差异
  const buf = await QRCode.toBuffer(text, { type: 'png', margin: 1, width: 480 })
  await writeFile(path, buf)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 执行 ilink 扫码登录主流程 */
export async function runQRLogin(opts: SetupOptions): Promise<SetupResult> {
  const apiBase = (opts.apiUrl || DEFAULT_API_BASE_URL).replace(/\/+$/, '') || DEFAULT_API_BASE_URL
  const botType = opts.botType || DEFAULT_BOT_TYPE
  const routeTag = (opts.routeTag || '').trim()
  const timeoutMs = (opts.timeoutSec && opts.timeoutSec > 0 ? opts.timeoutSec : 480) * 1000
  const debug = !!opts.debug
  const dispatcher = opts.proxy ? new ProxyAgent(opts.proxy) : undefined

  if (opts.proxy) {
    console.log(`使用代理：${opts.proxy.replace(/\/\/.*@/, '//***@')}`)
  }
  console.log(`ilink API: ${apiBase}`)

  let qr = await fetchBotQRCode(apiBase, botType, routeTag, dispatcher, debug)
  if (!qr.qrcode_img_content?.trim()) {
    throw new Error('服务器返回空 qrcode_img_content')
  }

  const printQR = async (url: string): Promise<void> => {
    console.log('\n请使用微信扫描下方二维码（或打开 URL）以连接 ilink 机器人：')
    console.log(`URL: ${url}`)
    await printTerminalQR(url)
    if (opts.qrImage) {
      try {
        await saveQRImage(url, opts.qrImage)
        console.log(`二维码已保存：${opts.qrImage}`)
      } catch (err) {
        process.stderr.write(`Warning: 保存二维码图片失败: ${(err as Error).message}\n`)
      }
    }
  }

  await printQR(qr.qrcode_img_content.trim())

  const deadline = Date.now() + timeoutMs
  let qrKey = qr.qrcode
  let refreshCount = 1
  let scannedPrinted = false

  while (Date.now() < deadline) {
    const status = await pollQRStatus(apiBase, qrKey, routeTag, dispatcher, debug)
    switch (status.status) {
      case '':
      case 'wait':
        await sleep(1000)
        continue

      case 'scaned':
        if (!scannedPrinted) {
          console.log('\n已扫码，请在手机上确认登录…')
          scannedPrinted = true
        }
        await sleep(1000)
        continue

      case 'expired':
        refreshCount++
        if (refreshCount > MAX_QR_REFRESH) {
          throw new Error('二维码多次过期，请重试 setup')
        }
        console.log(`\n二维码已过期，正在刷新 (${refreshCount}/${MAX_QR_REFRESH})…`)
        qr = await fetchBotQRCode(apiBase, botType, routeTag, dispatcher, debug)
        qrKey = qr.qrcode
        scannedPrinted = false
        if (qr.qrcode_img_content?.trim()) {
          await printQR(qr.qrcode_img_content.trim())
        }
        await sleep(1000)
        continue

      case 'confirmed': {
        const botToken = (status.bot_token || '').trim()
        const ilinkBotId = (status.ilink_bot_id || '').trim()
        if (!botToken) throw new Error('登录已确认但 bot_token 为空')
        if (!ilinkBotId) throw new Error('登录已确认但 ilink_bot_id 为空')
        console.log('\n✅ 已与微信建立连接。')
        return {
          botToken,
          ilinkBotId,
          baseUrl: (status.baseurl || '').trim() || apiBase,
          ilinkUserId: (status.ilink_user_id || '').trim(),
        }
      }

      default:
        await sleep(1000)
    }
  }

  throw new Error('等待扫码超时，请重试')
}

/** 渲染落地配置片段，便于复制粘贴到 ~/.ptrs/config.jsonc */
export function renderConfigSnippet(result: SetupResult): string {
  const lines = [
    '"weixin": {',
    '  "enabled": true,',
    `  "token": ${JSON.stringify(result.botToken)},`,
    `  "baseUrl": ${JSON.stringify(result.baseUrl)},`,
    `  "accountId": ${JSON.stringify(result.ilinkBotId)},`,
  ]
  if (result.ilinkUserId) {
    lines.push(`  "allowedUsers": [${JSON.stringify(result.ilinkUserId)}]`)
  } else {
    lines.push('  "allowedUsers": []')
  }
  lines.push('}')
  return lines.join('\n')
}
