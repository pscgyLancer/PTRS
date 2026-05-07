// AES-128-ECB + PKCS#7 加解密 + 微信 CDN 上传/下载
// 对应 cc-connect/platform/weixin/cdn.go

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto'
import { logger } from '../../utils/logger.js'

const BLOCK_SIZE = 16
const MAX_MEDIA_BYTES = 100 << 20 // 100 MiB
const HEX32_RE = /^[0-9a-fA-F]{32}$/

/** PKCS#7 padding */
export function pkcs7Pad(data: Buffer, blockSize: number = BLOCK_SIZE): Buffer {
  const n = blockSize - (data.length % blockSize)
  return Buffer.concat([data, Buffer.alloc(n, n)])
}

/** PKCS#7 unpadding */
export function pkcs7Unpad(data: Buffer, blockSize: number = BLOCK_SIZE): Buffer {
  if (data.length === 0 || data.length % blockSize !== 0) {
    throw new Error(`invalid padded length ${data.length}`)
  }
  const n = data[data.length - 1]
  if (n === 0 || n > blockSize || n > data.length) {
    throw new Error('invalid pkcs7 padding')
  }
  for (let i = data.length - n; i < data.length; i++) {
    if (data[i] !== n) throw new Error('invalid pkcs7 padding')
  }
  return data.subarray(0, data.length - n)
}

/** AES-128-ECB 加密（PKCS#7） */
export function encryptAesEcb(plaintext: Buffer, key: Buffer): Buffer {
  if (key.length !== 16) throw new Error(`aes key must be 16 bytes, got ${key.length}`)
  const cipher = createCipheriv('aes-128-ecb', key, null)
  cipher.setAutoPadding(false)
  const padded = pkcs7Pad(plaintext)
  return Buffer.concat([cipher.update(padded), cipher.final()])
}

/** AES-128-ECB 解密（PKCS#7） */
export function decryptAesEcb(ciphertext: Buffer, key: Buffer): Buffer {
  if (key.length !== 16) throw new Error(`aes key must be 16 bytes, got ${key.length}`)
  if (ciphertext.length % BLOCK_SIZE !== 0) {
    throw new Error(`ciphertext length ${ciphertext.length} not aligned to block`)
  }
  const decipher = createDecipheriv('aes-128-ecb', key, null)
  decipher.setAutoPadding(false)
  const out = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  return pkcs7Unpad(out)
}

/** 解析 CDNMedia.aes_key：base64(raw 16 bytes) 或 base64(32-char hex ASCII) → 16 bytes */
export function parseAesKey(aesKeyBase64: string, label: string): Buffer {
  const decoded = Buffer.from(aesKeyBase64.trim(), 'base64')
  if (decoded.length === 16) return decoded
  if (decoded.length === 32) {
    const s = decoded.toString('utf-8')
    if (HEX32_RE.test(s)) {
      return Buffer.from(s, 'hex')
    }
  }
  throw new Error(`${label}: aes_key must be 16 raw bytes or 32-char hex (base64-wrapped), got ${decoded.length} bytes`)
}

/** AES-128-ECB 加密后密文长度 */
export function aesEcbPaddedSize(plaintextLen: number): number {
  if (plaintextLen < 0) return 0
  return (Math.floor((plaintextLen + BLOCK_SIZE) / BLOCK_SIZE)) * BLOCK_SIZE
}

export function md5Hex(b: Buffer): string {
  return createHash('md5').update(b).digest('hex')
}

export function detectImageMime(b: Buffer): string {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 8 && b.subarray(0, 8).toString('binary') === '\x89PNG\r\n\x1a\n') return 'image/png'
  if (b.length >= 6) {
    const head = b.subarray(0, 6).toString('binary')
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif'
  }
  if (b.length >= 12 && b.subarray(0, 4).toString('binary') === 'RIFF' && b.subarray(8, 12).toString('binary') === 'WEBP') {
    return 'image/webp'
  }
  return 'image/jpeg'
}

export function buildCdnDownloadUrl(encParam: string, cdnBase: string): string {
  return `${cdnBase.replace(/\/+$/, '')}/download?encrypted_query_param=${encodeURIComponent(encParam)}`
}

export function buildCdnUploadUrl(cdnBase: string, uploadParam: string, filekey: string): string {
  return `${cdnBase.replace(/\/+$/, '')}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(filekey)}`
}

/** 已知微信国内 CDN 域名（必须直连，不走代理） */
export function isWeixinCdnHost(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl)
    const host = u.hostname.toLowerCase()
    return host.endsWith('.weixin.qq.com') || host.endsWith('.wechat.com')
  } catch {
    return false
  }
}

/** 下载 CDN 字节流（带大小限制） */
export async function fetchCdnBytes(fullUrl: string, label: string, fetchImpl: typeof fetch = fetch): Promise<Buffer> {
  const resp = await fetchImpl(fullUrl, { method: 'GET' })
  if (!resp.ok) {
    const text = await resp.text().catch(() => '')
    throw new Error(`${label}: CDN http ${resp.status}: ${text.slice(0, 256)}`)
  }
  const ab = await resp.arrayBuffer()
  if (ab.byteLength > MAX_MEDIA_BYTES) {
    throw new Error(`${label}: CDN body exceeds ${MAX_MEDIA_BYTES} bytes`)
  }
  return Buffer.from(ab)
}

/** 下载并解密 CDN 媒体 */
export async function downloadAndDecryptCdn(
  cdnBase: string,
  encParam: string,
  aesKeyBase64: string,
  label: string,
  fetchImpl: typeof fetch = fetch
): Promise<Buffer> {
  const key = parseAesKey(aesKeyBase64, label)
  const url = buildCdnDownloadUrl(encParam, cdnBase)
  const enc = await fetchCdnBytes(url, label, fetchImpl)
  try {
    return decryptAesEcb(enc, key)
  } catch (err) {
    throw new Error(`${label}: decrypt: ${(err as Error).message}`)
  }
}

/** 下载明文 CDN 媒体（部分入站图片不带 key） */
export async function downloadPlainCdn(
  cdnBase: string,
  encParam: string,
  label: string,
  fetchImpl: typeof fetch = fetch
): Promise<Buffer> {
  const url = buildCdnDownloadUrl(encParam, cdnBase)
  return fetchCdnBytes(url, label, fetchImpl)
}

const CDN_UPLOAD_MAX_RETRIES = 3

/** 加密明文并上传到 CDN，返回 download_param（x-encrypted-param 头） */
export async function uploadBufferToCdn(
  cdnUrl: string,
  plaintext: Buffer,
  aesKey: Buffer,
  label: string,
  fetchImpl: typeof fetch = fetch
): Promise<string> {
  const ciphertext = encryptAesEcb(plaintext, aesKey)
  let lastErr: Error | undefined
  for (let attempt = 1; attempt <= CDN_UPLOAD_MAX_RETRIES; attempt++) {
    try {
      const resp = await fetchImpl(cdnUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(ciphertext.buffer, ciphertext.byteOffset, ciphertext.byteLength) as unknown as BodyInit,
      })
      if (resp.status >= 400 && resp.status < 500) {
        const msg = resp.headers.get('x-error-message') || resp.statusText
        throw new Error(`${label}: CDN upload client error ${resp.status}: ${msg}`)
      }
      if (resp.status !== 200) {
        const msg = resp.headers.get('x-error-message') || `status ${resp.status}`
        lastErr = new Error(`${label}: CDN upload server error: ${msg}`)
        logger.warn('weixin: CDN upload server error', { label, attempt, error: lastErr.message })
        continue
      }
      const dl = resp.headers.get('x-encrypted-param')
      if (!dl) {
        lastErr = new Error(`${label}: CDN response missing x-encrypted-param`)
        logger.warn('weixin: CDN upload bad response', { label, attempt })
        continue
      }
      return dl
    } catch (err) {
      // 4xx 错误不重试
      if (err instanceof Error && err.message.includes('CDN upload client error')) throw err
      lastErr = err as Error
      logger.warn('weixin: CDN upload request failed', { label, attempt, error: lastErr.message })
    }
  }
  throw lastErr || new Error(`${label}: CDN upload failed after ${CDN_UPLOAD_MAX_RETRIES} attempts`)
}

export function randomAesKey(): Buffer {
  return randomBytes(16)
}

/** 将原始 AES key 编码为微信 sendMessage 期望的格式：base64(hex(key)) */
export function formatAesKeyForApi(key: Buffer): string {
  return Buffer.from(key.toString('hex'), 'utf-8').toString('base64')
}
