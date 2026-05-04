// 微信（个人，ilink bot）平台实现
// 对应 cc-connect/platform/weixin/weixin.go + media_outbound.go

import { resolve, join } from 'path'
import { homedir } from 'os'
import { randomUUID } from 'crypto'
import type { Platform, PlatformMessage, MessageHandler, SendOptions, WeixinConfig, Attachment } from '../../core/types.js'
import { logger } from '../../utils/logger.js'
import {
  ApiClient,
  DEFAULT_BASE_URL,
  DEFAULT_CDN_BASE_URL,
  DEFAULT_LONG_POLL_TIMEOUT_MS,
  randomHex,
} from './api.js'
import {
  MessageItemType,
  MessageType,
  MessageState,
  SessionExpiredErrcode,
  UploadMediaType,
  TypingStatus,
  type MessageItem,
  type WeixinMessage,
  type GetUploadURLReq,
} from './protocol.js'
import {
  aesEcbPaddedSize,
  buildCdnUploadUrl,
  formatAesKeyForApi,
  isWeixinCdnHost,
  md5Hex,
  randomAesKey,
  uploadBufferToCdn,
} from './cdn.js'
import { collectInboundMedia, isMediaOnly, ensureDir, readFileSafe, writeFileSafe } from './media.js'

const SESSION_KEY_PREFIX = 'weixin:dm:'
const MAX_WEIXIN_CHUNK = 3800
const SEND_MAX_RETRIES = 3
const SEND_RETRY_DELAY_MS = 500
const CHUNK_SEND_DELAY_MS = 100
const TYPING_TICKET_TTL_MS = 10 * 60 * 1000
const DEDUP_TTL_MS = 5 * 60 * 1000
const OLD_MESSAGE_THRESHOLD_MS = 60_000

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms))
}

function sanitizePathSegment(s: string): string {
  s = (s || '').trim() || 'default'
  return s.replace(/[\/\\:\x00]/g, '_')
}

/** 从 item_list 中提取用户可见文本（text + 引用 + 语音 ASR） */
function bodyFromItemList(items: MessageItem[]): string {
  if (!items?.length) return ''
  for (const item of items) {
    if (item.type === MessageItemType.TEXT) {
      const text = (item.text_item?.text || '').trim()
      const ref = item.ref_msg
      if (!ref) return text
      // 引用了媒体类型，直接返回正文
      const refType = ref.message_item?.type
      if (refType === MessageItemType.IMAGE || refType === MessageItemType.VOICE || refType === MessageItemType.FILE || refType === MessageItemType.VIDEO) {
        return text
      }
      const parts: string[] = []
      if (ref.title) parts.push(ref.title)
      if (ref.message_item) {
        const refBody = bodyFromItemList([ref.message_item])
        if (refBody) parts.push(refBody)
      }
      if (!parts.length) return text
      return `[引用: ${parts.join(' | ')}]\n${text}`
    }
    if (item.type === MessageItemType.VOICE) {
      const t = (item.voice_item?.text || '').trim()
      if (t) return t
    }
  }
  return ''
}

/** 按 unicode 字符长度切分（避免破坏多字节字符） */
function splitByCodepoint(s: string, max: number): string[] {
  if (max <= 0) return [s]
  const arr = Array.from(s)
  if (arr.length <= max) return [s]
  const out: string[] = []
  for (let i = 0; i < arr.length; i += max) {
    out.push(arr.slice(i, i + max).join(''))
  }
  return out
}

/** 微信（个人）平台 */
export class WeixinPlatform implements Platform {
  readonly name = 'weixin'
  /** ilink bot 协议无 editMessage 接口；engine 据此跳过流式增量，仅在 done 时发完整 markdown 消息 */
  readonly supportsStreaming = false
  private config: WeixinConfig
  private api: ApiClient
  private cdnBaseUrl: string
  private accountLabel: string
  private longPollMs: number
  private stateDir: string

  private handler?: MessageHandler
  private stopping = false
  private pollAbort?: AbortController

  /** 每个 peer 的 context_token（持久化） */
  private contextTokens = new Map<string, string>()
  private syncBuf = ''
  /** 消息去重 key → 时间 */
  private dedup = new Map<string, number>()
  /** 网关错误后暂停轮询的截止时间（ms） */
  private pauseUntil = 0
  /** typing ticket 缓存 */
  private typingTickets = new Map<string, { ticket: string; fetchedAt: number }>()

  /** 状态文件路径 */
  private syncBufPath = ''
  private tokensPath = ''

  constructor(config: WeixinConfig) {
    this.config = config
    this.api = new ApiClient({
      baseUrl: config.baseUrl || DEFAULT_BASE_URL,
      token: config.token,
      routeTag: config.routeTag,
      proxy: config.proxy,
    })
    this.cdnBaseUrl = (config.cdnBaseUrl || DEFAULT_CDN_BASE_URL).trim().replace(/\/+$/, '')
    this.accountLabel = sanitizePathSegment(config.accountId || 'default')
    this.longPollMs = config.longPollTimeoutMs || DEFAULT_LONG_POLL_TIMEOUT_MS
    this.stateDir = join(homedir(), '.ptrs', 'weixin', this.accountLabel)
    this.syncBufPath = join(this.stateDir, 'get_updates.buf')
    this.tokensPath = join(this.stateDir, 'context_tokens.json')
  }

  // ---------- 持久化 ----------

  private async loadState(): Promise<void> {
    await ensureDir(this.stateDir)
    const buf = await readFileSafe(this.syncBufPath)
    if (buf !== null) this.syncBuf = buf
    const tokensRaw = await readFileSafe(this.tokensPath)
    if (tokensRaw) {
      try {
        const obj = JSON.parse(tokensRaw) as Record<string, string>
        for (const [k, v] of Object.entries(obj)) {
          if (typeof v === 'string') this.contextTokens.set(k, v)
        }
      } catch (err) {
        logger.warn('weixin: parse context_tokens failed', { error: String(err) })
      }
    }
  }

  private async persistSyncBuf(buf: string): Promise<void> {
    this.syncBuf = buf
    try {
      await writeFileSafe(this.syncBufPath, buf)
    } catch (err) {
      logger.warn('weixin: save sync buf failed', { error: String(err) })
    }
  }

  private async persistTokens(): Promise<void> {
    try {
      const obj: Record<string, string> = {}
      for (const [k, v] of this.contextTokens) obj[k] = v
      await writeFileSafe(this.tokensPath, JSON.stringify(obj, null, 2))
    } catch (err) {
      logger.warn('weixin: save context tokens failed', { error: String(err) })
    }
  }

  private setContextToken(peer: string, token: string): void {
    if (!peer || !token) return
    this.contextTokens.set(peer, token)
    void this.persistTokens()
  }

  private getContextToken(peer: string): string {
    return this.contextTokens.get(peer) || ''
  }

  // ---------- 状态控制 ----------

  private isPaused(): boolean {
    if (this.pauseUntil === 0) return false
    if (Date.now() >= this.pauseUntil) {
      this.pauseUntil = 0
      return false
    }
    return true
  }

  private pauseSession(durationMs: number): void {
    this.pauseUntil = Date.now() + durationMs
    logger.warn('weixin: session paused after gateway error', { durationMs, account: this.accountLabel })
  }

  // ---------- 启动 / 停止 ----------

  async start(handler: MessageHandler): Promise<void> {
    if (this.stopping) throw new Error('weixin: platform stopped')
    this.handler = handler
    await this.loadState()
    logger.info('Weixin platform started', {
      account: this.accountLabel,
      stateDir: this.stateDir,
      baseUrl: this.config.baseUrl || DEFAULT_BASE_URL,
      cdnBaseUrl: this.cdnBaseUrl,
      hasProxy: !!this.config.proxy,
      tokenCount: this.contextTokens.size,
    })
    this.pollAbort = new AbortController()
    void this.pollLoop(this.pollAbort.signal)
  }

  async stop(): Promise<void> {
    this.stopping = true
    if (this.pollAbort) {
      this.pollAbort.abort()
      this.pollAbort = undefined
    }
    logger.info('Weixin platform stopping')
  }

  // ---------- 长轮询 ----------

  private async pollLoop(signal: AbortSignal): Promise<void> {
    let backoff = 1000
    const maxBackoff = 30_000
    while (!signal.aborted) {
      if (this.isPaused()) {
        await sleep(5000)
        continue
      }
      try {
        const resp = await this.api.getUpdates(this.syncBuf, this.longPollMs)
        if (resp.errcode === SessionExpiredErrcode) {
          this.pauseSession(60 * 60 * 1000)
          continue
        }
        if (resp.ret && resp.ret !== 0 && resp.errmsg) {
          logger.warn('weixin: getUpdates ret', { ret: resp.ret, errcode: resp.errcode, errmsg: resp.errmsg })
        }
        if (resp.get_updates_buf) {
          await this.persistSyncBuf(resp.get_updates_buf)
        }
        backoff = 1000
        if (this.handler && resp.msgs?.length) {
          for (const m of resp.msgs) {
            try {
              await this.dispatchInbound(m)
            } catch (err) {
              logger.error('weixin: dispatch inbound failed', { error: String(err) })
            }
          }
        }
      } catch (err) {
        if (signal.aborted) return
        logger.warn('weixin: getUpdates failed', { error: (err as Error).message, backoffMs: backoff })
        await sleep(backoff)
        backoff = Math.min(backoff * 2, maxBackoff)
      }
    }
  }

  // ---------- 入站派发 ----------

  private async dispatchInbound(m: WeixinMessage): Promise<void> {
    if (!m) return
    // 仅处理用户消息，跳过 bot 自身消息
    if (m.message_type === MessageType.BOT) return
    if (m.message_type !== undefined && m.message_type !== 0 && m.message_type !== MessageType.USER) return

    const from = (m.from_user_id || '').trim()
    if (!from) return

    // allowedUsers 过滤（白名单）
    if (this.config.allowedUsers?.length && !this.config.allowedUsers.includes(from)) {
      logger.debug('weixin: sender not in allowedUsers', { from })
      return
    }

    // 旧消息过滤
    if (m.create_time_ms && Date.now() - m.create_time_ms > OLD_MESSAGE_THRESHOLD_MS) {
      logger.debug('weixin: skip old message', { ageMs: Date.now() - m.create_time_ms })
      return
    }

    // 去重
    const dedupKey = `${from}|${m.message_id || 0}|${m.seq || 0}|${m.create_time_ms || 0}|${(m.client_id || '').trim()}`
    const now = Date.now()
    for (const [k, ts] of this.dedup) {
      if (now - ts > DEDUP_TTL_MS) this.dedup.delete(k)
    }
    if (this.dedup.has(dedupKey)) return
    this.dedup.set(dedupKey, now)

    // 缓存 context_token + 预热 typing ticket
    const token = (m.context_token || '').trim()
    if (token) {
      this.setContextToken(from, token)
      void this.refreshTypingTicket(from, token)
    }

    const items = m.item_list || []
    const body = bodyFromItemList(items)
    let attachments: Attachment[] = []
    if (this.cdnBaseUrl) {
      attachments = await collectInboundMedia(this.cdnBaseUrl, items)
    }
    let content = body
    if (!content.trim() && !attachments.length && isMediaOnly(items)) {
      content = '[收到媒体消息：CDN 下载或解密失败，或未配置 cdnBaseUrl；请改用文字说明。]'
    }
    if (!content.trim() && !attachments.length) return

    const messageId = m.message_id ? String(m.message_id) : randomHex(8)
    const platformMsg: PlatformMessage = {
      platform: this.name,
      chatId: from,
      userId: from,
      content,
      messageId,
      attachments: attachments.length ? attachments : undefined,
    }

    // 不 await，允许并发处理
    this.handler!(platformMsg).catch(err => {
      logger.error('weixin: handler error', { from, error: String(err) })
    })
  }

  // ---------- typing ----------

  private async getTypingTicket(peerId: string, contextToken: string): Promise<string> {
    const cached = this.typingTickets.get(peerId)
    if (cached && Date.now() - cached.fetchedAt < TYPING_TICKET_TTL_MS) {
      return cached.ticket
    }
    try {
      const resp = await this.api.getConfig(peerId, contextToken)
      const ticket = (resp.typing_ticket || '').trim()
      if (!ticket) return ''
      this.typingTickets.set(peerId, { ticket, fetchedAt: Date.now() })
      return ticket
    } catch (err) {
      logger.debug('weixin: getConfig for typing ticket failed', { peer: peerId, error: String(err) })
      return ''
    }
  }

  private refreshTypingTicket(peer: string, contextToken: string): void {
    void this.getTypingTicket(peer, contextToken)
  }

  /** Engine 每 5s 调用一次：发送一次 START（微信会自动停止） */
  async indicateTyping(chatId: string): Promise<void> {
    const token = this.getContextToken(chatId)
    if (!token) return
    const ticket = await this.getTypingTicket(chatId, token)
    if (!ticket) return
    try {
      await this.api.sendTyping(chatId, ticket, TypingStatus.START)
    } catch (err) {
      logger.debug('weixin: sendTyping failed', { peer: chatId, error: String(err) })
    }
  }

  // ---------- 出站：文本 ----------

  async send(chatId: string, text: string, _options?: SendOptions): Promise<string> {
    const token = this.getContextToken(chatId)
    if (!token) {
      logger.warn('weixin: missing context_token for peer (user must message bot first)', { peer: chatId })
      return ''
    }
    if (!text || !text.trim()) return ''
    const chunks = splitByCodepoint(text, MAX_WEIXIN_CHUNK)
    let lastSeq = ''
    for (let i = 0; i < chunks.length; i++) {
      if (i > 0) await sleep(CHUNK_SEND_DELAY_MS)
      try {
        await this.sendTextWithRetry(chatId, chunks[i])
        lastSeq = randomUUID()
      } catch (err) {
        logger.error('weixin: send chunk failed', { peer: chatId, chunk: i, error: String(err) })
        return lastSeq
      }
    }
    return lastSeq
  }

  private async sendTextWithRetry(peer: string, chunk: string): Promise<void> {
    let token = this.getContextToken(peer)
    let lastErr: Error | undefined
    for (let attempt = 0; attempt < SEND_MAX_RETRIES; attempt++) {
      try {
        const clientId = 'ptrs-' + randomHex(6)
        await this.api.sendText(peer, chunk, token, clientId)
        return
      } catch (err) {
        lastErr = err as Error
        const msg = lastErr.message
        if (!msg.includes('ret=-2')) throw lastErr
        logger.warn('weixin: sendMessage ret=-2, retrying with fresh token', { attempt: attempt + 1, peer })
        await sleep(SEND_RETRY_DELAY_MS)
        const fresh = this.getContextToken(peer)
        if (fresh && fresh !== token) token = fresh
      }
    }
    throw lastErr || new Error('weixin: send failed')
  }

  // ---------- 出站：媒体（CDN 加密上传） ----------

  /** 上传明文到微信 CDN，返回 download_param + AES key + 大小信息 */
  private async uploadToCdn(
    to: string,
    plaintext: Buffer,
    mediaType: number,
    label: string
  ): Promise<{ downloadParam: string; aesKey: Buffer; cipherSize: number; rawSize: number }> {
    if (!plaintext.length) throw new Error(`weixin: ${label}: empty payload`)
    if (!this.cdnBaseUrl) throw new Error('weixin: cdnBaseUrl is empty')
    const aesKey = randomAesKey()
    const filekey = randomHex(16)
    const req: GetUploadURLReq = {
      filekey,
      media_type: mediaType,
      to_user_id: to,
      rawsize: plaintext.length,
      rawfilemd5: md5Hex(plaintext),
      filesize: aesEcbPaddedSize(plaintext.length),
      no_need_thumb: true,
      aeskey: aesKey.toString('hex'),
      base_info: {},
    }
    const resp = await this.api.getUploadUrl(req)
    let cdnUrl: string
    if (resp.upload_full_url) {
      cdnUrl = resp.upload_full_url
    } else {
      cdnUrl = buildCdnUploadUrl(this.cdnBaseUrl, resp.upload_param!, filekey)
    }

    // 国内 CDN 必须直连：使用全局 fetch（不带 dispatcher，绕过环境变量代理）。
    // 注：undici 全局 dispatcher 可能被 HTTPS_PROXY 影响，这里显式不传 dispatcher。
    const directFetch: typeof fetch = (input, init) => fetch(input, init)
    const cdnFetch = isWeixinCdnHost(cdnUrl) ? directFetch : fetch
    const dl = await uploadBufferToCdn(cdnUrl, plaintext, aesKey, label, cdnFetch)
    return { downloadParam: dl, aesKey, cipherSize: aesEcbPaddedSize(plaintext.length), rawSize: plaintext.length }
  }

  /** 发送单个 message_item，带 ret=-2 重试 */
  private async sendItemWithRetry(peer: string, item: MessageItem): Promise<void> {
    let token = this.getContextToken(peer)
    let lastErr: Error | undefined
    for (let attempt = 0; attempt < SEND_MAX_RETRIES; attempt++) {
      try {
        await this.api.sendMessage({
          from_user_id: '',
          to_user_id: peer,
          client_id: 'ptrs-' + randomHex(8),
          message_type: MessageType.BOT,
          message_state: MessageState.FINISH,
          item_list: [item],
          context_token: token,
        })
        return
      } catch (err) {
        lastErr = err as Error
        if (!lastErr.message.includes('ret=-2')) throw lastErr
        logger.warn('weixin: sendMessage ret=-2 for media, retrying', { attempt: attempt + 1, peer })
        await sleep(SEND_RETRY_DELAY_MS)
        const fresh = this.getContextToken(peer)
        if (fresh && fresh !== token) token = fresh
      }
    }
    throw lastErr || new Error('weixin: send media failed')
  }

  async sendImage(chatId: string, imageData: Buffer, caption?: string, _filename?: string): Promise<void> {
    const token = this.getContextToken(chatId)
    if (!token) {
      logger.warn('weixin: cannot sendImage, missing context_token', { peer: chatId })
      return
    }
    try {
      const ref = await this.uploadToCdn(chatId, imageData, UploadMediaType.IMAGE, 'SendImage')
      const item: MessageItem = {
        type: MessageItemType.IMAGE,
        image_item: {
          media: {
            encrypt_query_param: ref.downloadParam,
            aes_key: formatAesKeyForApi(ref.aesKey),
            encrypt_type: 1,
          },
          mid_size: ref.cipherSize,
        },
      }
      await this.sendItemWithRetry(chatId, item)
      if (caption?.trim()) {
        await sleep(CHUNK_SEND_DELAY_MS)
        await this.send(chatId, caption)
      }
    } catch (err) {
      logger.error('weixin: sendImage failed', { peer: chatId, error: String(err) })
    }
  }

  async sendFile(chatId: string, fileData: Buffer, filename: string, caption?: string): Promise<void> {
    const token = this.getContextToken(chatId)
    if (!token) {
      logger.warn('weixin: cannot sendFile, missing context_token', { peer: chatId })
      return
    }
    try {
      const name = (filename || '').trim() || 'file.bin'
      const ref = await this.uploadToCdn(chatId, fileData, UploadMediaType.FILE, 'SendFile')
      const item: MessageItem = {
        type: MessageItemType.FILE,
        file_item: {
          media: {
            encrypt_query_param: ref.downloadParam,
            aes_key: formatAesKeyForApi(ref.aesKey),
            encrypt_type: 1,
          },
          file_name: name,
          len: String(ref.rawSize),
        },
      }
      await this.sendItemWithRetry(chatId, item)
      if (caption?.trim()) {
        await sleep(CHUNK_SEND_DELAY_MS)
        await this.send(chatId, caption)
      }
    } catch (err) {
      logger.error('weixin: sendFile failed', { peer: chatId, error: String(err) })
    }
  }

  // ---------- 不支持的能力（默认 no-op） ----------

  /** 微信不支持表情反应；返回空表示无副作用 */
  async react(_chatId: string, _messageId: string, _emoji: string): Promise<string | void> {
    return
  }

  /** 用于其它平台风格的"快捷菜单"，微信不支持 */
  // setMenu/sendCommandCard/sendStreaming/editMessage/deleteMessage 全部不实现
}

export { SESSION_KEY_PREFIX }
