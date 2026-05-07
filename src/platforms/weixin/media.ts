// 微信（个人）入站媒体收集
// 对应 cc-connect/platform/weixin/media_inbound.go

import { mkdir, readFile, writeFile, access } from 'fs/promises'
import { extname } from 'path'
import type { Attachment } from '../../core/types.js'
import { downloadAndDecryptCdn, downloadPlainCdn, detectImageMime } from './cdn.js'
import { MessageItemType, type MessageItem, type ImageItem } from './protocol.js'
import { logger } from '../../utils/logger.js'

/** 推断扩展名对应的 MIME（最小集，覆盖常见类型） */
function mimeFromExt(name: string): string {
  const ext = extname(name).toLowerCase()
  const map: Record<string, string> = {
    '.pdf': 'application/pdf',
    '.txt': 'text/plain',
    '.json': 'application/json',
    '.zip': 'application/zip',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.mp3': 'audio/mpeg',
    '.mp4': 'video/mp4',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  }
  return map[ext] || 'application/octet-stream'
}

/** 提取图片解密所需材料：encrypt_query_param + base64(aes_key) */
function imageDecryptMaterial(img?: ImageItem): { encParam: string; aesKeyBase64: string; ok: boolean } {
  if (!img?.media) return { encParam: '', aesKeyBase64: '', ok: false }
  const encParam = (img.media.encrypt_query_param || '').trim()
  if (!encParam) return { encParam: '', aesKeyBase64: '', ok: false }
  // 入站图片优先用 aeskey（hex 格式的原始 key）
  const hex = (img.aeskey || '').trim()
  if (hex) {
    try {
      const raw = Buffer.from(hex, 'hex')
      if (raw.length === 16) {
        return { encParam, aesKeyBase64: raw.toString('base64'), ok: true }
      }
    } catch {/* fall through */}
  }
  const k = (img.media.aes_key || '').trim()
  if (k) return { encParam, aesKeyBase64: k, ok: true }
  return { encParam, aesKeyBase64: '', ok: false }
}

/** 入站媒体收集（图片/文件/视频/语音）。失败的 item 会被跳过。 */
export async function collectInboundMedia(
  cdnBaseUrl: string,
  items: MessageItem[]
): Promise<Attachment[]> {
  if (!cdnBaseUrl.trim() || !items.length) return []
  const results: Attachment[] = []
  const seen = new Set<string>()
  const tryEnc = (enc: string): boolean => {
    if (!enc || seen.has(enc)) return false
    seen.add(enc)
    return true
  }

  for (const it of items) {
    try {
      switch (it.type) {
        case MessageItemType.IMAGE: {
          const { encParam, aesKeyBase64, ok } = imageDecryptMaterial(it.image_item)
          if (!encParam || !tryEnc(encParam)) continue
          let buf: Buffer
          if (ok && aesKeyBase64) {
            buf = await downloadAndDecryptCdn(cdnBaseUrl, encParam, aesKeyBase64, 'weixin inbound image')
          } else {
            buf = await downloadPlainCdn(cdnBaseUrl, encParam, 'weixin inbound image-plain')
          }
          const mime = detectImageMime(buf)
          results.push({ type: 'image', name: 'image' + (mime === 'image/png' ? '.png' : '.jpg'), mimeType: mime, data: buf.toString('base64') })
          break
        }
        case MessageItemType.FILE: {
          const f = it.file_item
          if (!f?.media) continue
          const enc = (f.media.encrypt_query_param || '').trim()
          const key = (f.media.aes_key || '').trim()
          if (!enc || !key || !tryEnc(enc)) continue
          const buf = await downloadAndDecryptCdn(cdnBaseUrl, enc, key, 'weixin inbound file')
          const name = (f.file_name || '').trim() || 'attachment.bin'
          results.push({ type: 'file', name, mimeType: mimeFromExt(name), data: buf.toString('base64') })
          break
        }
        case MessageItemType.VIDEO: {
          const v = it.video_item
          if (!v?.media) continue
          const enc = (v.media.encrypt_query_param || '').trim()
          const key = (v.media.aes_key || '').trim()
          if (!enc || !key || !tryEnc(enc)) continue
          const buf = await downloadAndDecryptCdn(cdnBaseUrl, enc, key, 'weixin inbound video')
          results.push({ type: 'file', name: 'video.mp4', mimeType: 'video/mp4', data: buf.toString('base64') })
          break
        }
        case MessageItemType.VOICE: {
          const v = it.voice_item
          if (!v?.media) continue
          // 微信已附带 ASR 文本时，bodyFromItemList 会拿到，跳过 binary
          if ((v.text || '').trim()) continue
          const enc = (v.media.encrypt_query_param || '').trim()
          const key = (v.media.aes_key || '').trim()
          if (!enc || !key || !tryEnc(enc)) continue
          const buf = await downloadAndDecryptCdn(cdnBaseUrl, enc, key, 'weixin inbound voice')
          results.push({ type: 'file', name: 'voice.silk', mimeType: 'audio/silk', data: buf.toString('base64') })
          break
        }
      }
    } catch (err) {
      logger.warn('weixin: inbound CDN failed', { type: it.type, error: (err as Error).message })
    }
  }
  return results
}

/** 是否仅由媒体 item 组成（用于失败时给用户提示） */
export function isMediaOnly(items: MessageItem[]): boolean {
  for (const it of items) {
    switch (it.type) {
      case MessageItemType.IMAGE:
      case MessageItemType.VIDEO:
      case MessageItemType.FILE:
        return true
      case MessageItemType.VOICE:
        if (!it.voice_item || !(it.voice_item.text || '').trim()) return true
        break
    }
  }
  return false
}

/** 文件持久化辅助（context_token / sync buf） */
export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
}

export async function readFileSafe(path: string): Promise<string | null> {
  try {
    await access(path)
    return await readFile(path, 'utf-8')
  } catch {
    return null
  }
}

export async function writeFileSafe(path: string, data: string): Promise<void> {
  await writeFile(path, data, { encoding: 'utf-8', mode: 0o600 })
}
