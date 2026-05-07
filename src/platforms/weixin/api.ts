// 微信 ilink bot HTTP API 客户端
// 对应 cc-connect/platform/weixin/client.go

import { randomBytes } from 'crypto'
import { ProxyAgent, Dispatcher } from 'undici'
import type {
  GetUpdatesReq,
  GetUpdatesResp,
  SendMessageReq,
  SendMessageResp,
  GetUploadURLReq,
  GetUploadURLResp,
  SendTypingReq,
  GetConfigReq,
  GetConfigResp,
  WeixinOutboundMsg,
  MessageItem,
} from './protocol.js'
import { MessageItemType, MessageType, MessageState } from './protocol.js'
import { logger } from '../../utils/logger.js'

export const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com'
export const DEFAULT_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'
export const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000
export const DEFAULT_API_TIMEOUT_MS = 15_000
export const CHANNEL_VERSION = 'ptrs-weixin/1.0'

const MAX_RESPONSE_BODY = 64 << 20 // 64 MiB

function randomWechatUin(): string {
  const buf = randomBytes(4)
  const u = (buf[0] << 24 >>> 0) | (buf[1] << 16) | (buf[2] << 8) | buf[3]
  return Buffer.from(String(u >>> 0), 'utf-8').toString('base64')
}

export function randomHex(n: number): string {
  return randomBytes(n).toString('hex')
}

function truncateForLog(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max) + '…'
}

export interface ApiClientOptions {
  baseUrl?: string
  token: string
  routeTag?: string
  proxy?: string
  /** API 普通请求超时（毫秒） */
  apiTimeoutMs?: number
}

export class ApiClient {
  readonly baseUrl: string
  readonly token: string
  readonly routeTag: string
  readonly apiTimeoutMs: number
  /** undici ProxyAgent（仅 ilink API 走代理；CDN 始终直连） */
  private apiDispatcher?: Dispatcher

  constructor(opts: ApiClientOptions) {
    let base = (opts.baseUrl || DEFAULT_BASE_URL).trim()
    base = base.replace(/\/+$/, '') + '/'
    this.baseUrl = base
    this.token = opts.token.trim()
    this.routeTag = (opts.routeTag || '').trim()
    this.apiTimeoutMs = opts.apiTimeoutMs || DEFAULT_API_TIMEOUT_MS
    if (opts.proxy) {
      this.apiDispatcher = new ProxyAgent(opts.proxy)
      logger.info('weixin: using proxy for ilink API', { proxy: opts.proxy.replace(/\/\/.*@/, '//***@') })
    }
  }

  /** 获取 ilink API 的 fetch dispatcher（带代理时返回 ProxyAgent） */
  getApiDispatcher(): Dispatcher | undefined {
    return this.apiDispatcher
  }

  private async post<T>(endpoint: string, body: unknown, timeoutMs: number, label: string): Promise<T> {
    const url = this.baseUrl + endpoint.replace(/^\/+/, '')
    const payload = JSON.stringify(body)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'AuthorizationType': 'ilink_bot_token',
        'Content-Length': String(Buffer.byteLength(payload)),
        'X-WECHAT-UIN': randomWechatUin(),
      }
      if (this.token) headers['Authorization'] = 'Bearer ' + this.token
      if (this.routeTag) headers['SKRouteTag'] = this.routeTag

      const init: RequestInit & { dispatcher?: Dispatcher } = {
        method: 'POST',
        headers,
        body: payload,
        signal: controller.signal,
      }
      if (this.apiDispatcher) init.dispatcher = this.apiDispatcher

      const resp = await fetch(url, init as RequestInit)
      const ab = await resp.arrayBuffer()
      if (ab.byteLength > MAX_RESPONSE_BODY) {
        throw new Error(`weixin: ${label}: response body exceeds ${MAX_RESPONSE_BODY} bytes`)
      }
      const raw = Buffer.from(ab)
      if (resp.status !== 200) {
        throw new Error(`weixin: ${label}: http ${resp.status}: ${truncateForLog(raw.toString('utf-8'), 512)}`)
      }
      if (raw.length === 0) return undefined as T
      try {
        return JSON.parse(raw.toString('utf-8')) as T
      } catch (err) {
        throw new Error(`weixin: ${label}: response json: ${(err as Error).message}: ${truncateForLog(raw.toString('utf-8'), 256)}`)
      }
    } finally {
      clearTimeout(timer)
    }
  }

  /** 长轮询拉取消息。超时返回空消息（保持 buf）。 */
  async getUpdates(buf: string, timeoutMs: number): Promise<GetUpdatesResp> {
    const req: GetUpdatesReq = {
      get_updates_buf: buf,
      base_info: { channel_version: CHANNEL_VERSION },
    }
    const longTimeout = (timeoutMs || DEFAULT_LONG_POLL_TIMEOUT_MS) + 5_000
    try {
      return await this.post<GetUpdatesResp>('ilink/bot/getupdates', req, longTimeout, 'getUpdates')
    } catch (err) {
      const msg = (err as Error).message || String(err)
      // 超时/abort 视为空轮询
      if (msg.includes('aborted') || msg.includes('timeout') || msg.includes('AbortError')) {
        return { ret: 0, msgs: [], get_updates_buf: buf }
      }
      throw err
    }
  }

  async sendMessage(msg: WeixinOutboundMsg): Promise<void> {
    const req: SendMessageReq = { msg, base_info: { channel_version: CHANNEL_VERSION } }
    const resp = await this.post<SendMessageResp | undefined>('ilink/bot/sendmessage', req, this.apiTimeoutMs, 'sendMessage')
    if (!resp) return
    if (resp.ret !== undefined && resp.ret !== 0) {
      logger.warn('weixin: sendMessage declined by API', {
        ret: resp.ret, errcode: resp.errcode, errmsg: resp.errmsg,
      })
      throw new Error(`weixin: sendMessage: ret=${resp.ret} errcode=${resp.errcode || 0} errmsg=${resp.errmsg || ''}`)
    }
  }

  async getUploadUrl(req: GetUploadURLReq): Promise<GetUploadURLResp> {
    req.base_info = { channel_version: CHANNEL_VERSION }
    const resp = await this.post<GetUploadURLResp>('ilink/bot/getuploadurl', req, this.apiTimeoutMs, 'getUploadUrl')
    const up = (resp.upload_param || '').trim()
    const full = (resp.upload_full_url || '').trim()
    if (!up && !full) {
      throw new Error(`weixin: getUploadUrl: empty upload_param and upload_full_url`)
    }
    return resp
  }

  async getConfig(userId: string, contextToken: string): Promise<GetConfigResp> {
    const req: GetConfigReq = {
      ilink_user_id: userId,
      context_token: contextToken,
      base_info: { channel_version: CHANNEL_VERSION },
    }
    const resp = await this.post<GetConfigResp>('ilink/bot/getconfig', req, this.apiTimeoutMs, 'getConfig')
    if ((resp.ret && resp.ret !== 0) || (resp.errcode && resp.errcode !== 0)) {
      throw new Error(`weixin: getConfig ret=${resp.ret || 0} errcode=${resp.errcode || 0} errmsg=${resp.errmsg || ''}`)
    }
    return resp
  }

  async sendTyping(userId: string, ticket: string, status: number): Promise<void> {
    const req: SendTypingReq = {
      ilink_user_id: userId,
      typing_ticket: ticket,
      status,
      base_info: { channel_version: CHANNEL_VERSION },
    }
    await this.post('ilink/bot/sendtyping', req, this.apiTimeoutMs, 'sendTyping')
  }

  /** 发送纯文本（仅 1 个 text item） */
  async sendText(to: string, text: string, contextToken: string, clientId: string): Promise<void> {
    if (!contextToken.trim()) throw new Error('weixin: context_token is required for send')
    if (!text.trim()) throw new Error('weixin: sendText: empty text')
    const items: MessageItem[] = [{
      type: MessageItemType.TEXT,
      text_item: { text },
    }]
    await this.sendMessage({
      from_user_id: '',
      to_user_id: to,
      client_id: clientId,
      message_type: MessageType.BOT,
      message_state: MessageState.FINISH,
      item_list: items,
      context_token: contextToken,
    })
  }

  /** 发送单个 message_item（用于媒体） */
  async sendItem(to: string, item: MessageItem, contextToken: string, clientId: string): Promise<void> {
    if (!contextToken.trim()) throw new Error('weixin: context_token is required for send')
    await this.sendMessage({
      from_user_id: '',
      to_user_id: to,
      client_id: clientId,
      message_type: MessageType.BOT,
      message_state: MessageState.FINISH,
      item_list: [item],
      context_token: contextToken,
    })
  }
}
