// 会话管理（支持持久化）

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs'
import { join, dirname } from 'path'
import { homedir } from 'os'
import type { Session } from './types.js'
import { logger } from '../utils/logger.js'

/** 持久化的会话数据 */
interface PersistedSession {
  chatId: string
  platform: string
  projectId: string
  agentSessionId: string | null
  createdAt: string
  updatedAt: string
}

/** 会话管理器 */
export class SessionManager {
  private sessions: Map<string, Session> = new Map()
  private persistPath: string
  private saveTimer?: NodeJS.Timeout

  constructor(persistDir?: string) {
    const dir = persistDir || join(homedir(), '.ai-im-bridge')
    this.persistPath = join(dir, 'sessions.json')
    this.load()
  }

  /** 生成会话键 */
  private getKey(platform: string, chatId: string): string {
    return `${platform}:${chatId}`
  }

  /** 从文件加载会话 */
  private load(): void {
    try {
      if (!existsSync(this.persistPath)) return
      const raw = readFileSync(this.persistPath, 'utf-8')
      const data: Record<string, PersistedSession> = JSON.parse(raw)
      for (const [key, s] of Object.entries(data)) {
        this.sessions.set(key, {
          chatId: s.chatId,
          platform: s.platform,
          projectId: s.projectId,
          agentSessionId: s.agentSessionId,
          createdAt: new Date(s.createdAt),
          updatedAt: new Date(s.updatedAt),
        })
      }
      logger.info('Sessions loaded', { count: this.sessions.size, path: this.persistPath })
    } catch (error) {
      logger.warn('Failed to load sessions', { error: String(error) })
    }
  }

  /** 保存会话到文件（防抖） */
  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => this.save(), 1000)
  }

  /** 立即保存 */
  private save(): void {
    try {
      const dir = dirname(this.persistPath)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })

      const data: Record<string, PersistedSession> = {}
      for (const [key, s] of this.sessions) {
        data[key] = {
          chatId: s.chatId,
          platform: s.platform,
          projectId: s.projectId,
          agentSessionId: s.agentSessionId,
          createdAt: s.createdAt.toISOString(),
          updatedAt: s.updatedAt.toISOString(),
        }
      }
      writeFileSync(this.persistPath, JSON.stringify(data, null, 2), 'utf-8')
    } catch (error) {
      logger.error('Failed to save sessions', { error: String(error) })
    }
  }

  /** 获取或创建会话 */
  getOrCreate(platform: string, chatId: string, projectId: string): Session {
    const key = this.getKey(platform, chatId)
    let session = this.sessions.get(key)

    if (!session) {
      session = {
        chatId,
        platform,
        projectId,
        agentSessionId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }
      this.sessions.set(key, session)
      this.scheduleSave()
    }

    return session
  }

  /** 获取会话 */
  get(platform: string, chatId: string): Session | undefined {
    return this.sessions.get(this.getKey(platform, chatId))
  }

  /** 更新会话的 agentSessionId */
  setAgentSessionId(platform: string, chatId: string, agentSessionId: string): void {
    const key = this.getKey(platform, chatId)
    const session = this.sessions.get(key)
    if (session) {
      session.agentSessionId = agentSessionId
      session.updatedAt = new Date()
      this.scheduleSave()
    }
  }

  /** 清除会话 */
  clear(platform: string, chatId: string): void {
    const key = this.getKey(platform, chatId)
    const session = this.sessions.get(key)
    if (session) {
      session.agentSessionId = null
      session.updatedAt = new Date()
      this.scheduleSave()
    }
  }

  /** 删除会话 */
  delete(platform: string, chatId: string): boolean {
    const result = this.sessions.delete(this.getKey(platform, chatId))
    if (result) this.scheduleSave()
    return result
  }

  /** 获取所有会话 */
  getAll(): Session[] {
    return Array.from(this.sessions.values())
  }

  /** 获取会话数量 */
  get size(): number {
    return this.sessions.size
  }
}
