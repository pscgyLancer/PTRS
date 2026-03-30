// 会话管理

import type { Session } from './types.js'

/** 会话管理器 */
export class SessionManager {
  private sessions: Map<string, Session> = new Map()

  /** 生成会话键 */
  private getKey(platform: string, chatId: string): string {
    return `${platform}:${chatId}`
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
    }
  }

  /** 清除会话 */
  clear(platform: string, chatId: string): void {
    const key = this.getKey(platform, chatId)
    const session = this.sessions.get(key)
    if (session) {
      session.agentSessionId = null
      session.updatedAt = new Date()
    }
  }

  /** 删除会话 */
  delete(platform: string, chatId: string): boolean {
    return this.sessions.delete(this.getKey(platform, chatId))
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
