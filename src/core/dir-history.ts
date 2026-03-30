// 目录历史管理 - 参考 cc-connect 实现

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs'
import { join, dirname, isAbsolute, resolve } from 'path'
import { homedir } from 'os'
import { logger } from '../utils/logger.js'

/** 配置存储目录 */
const CONFIG_DIR = join(homedir(), '.cc-connect')
const HISTORY_FILE = join(CONFIG_DIR, 'dir-history.json')

/** 默认历史记录大小 */
const DEFAULT_HISTORY_SIZE = 10

/** 目录历史管理器 */
export class DirHistory {
  private entries: Map<string, string[]> = new Map()
  private maxSize: number

  constructor(maxSize: number = DEFAULT_HISTORY_SIZE) {
    this.maxSize = maxSize
    this.load()
  }

  /** 添加目录到历史 */
  add(project: string, dir: string): void {
    if (!dir) return

    const entries = this.entries.get(project) || []

    // 移除已存在的相同目录
    const filtered = entries.filter(d => d !== dir)

    // 添加到最前面
    filtered.unshift(dir)

    // 限制大小
    if (filtered.length > this.maxSize) {
      filtered.length = this.maxSize
    }

    this.entries.set(project, filtered)
    this.save()
  }

  /** 获取项目的历史记录 */
  list(project: string): string[] {
    const entries = this.entries.get(project)
    return entries ? [...entries] : []
  }

  /** 获取指定索引的目录（1-based） */
  get(project: string, index: number): string | undefined {
    const entries = this.entries.get(project)
    if (!entries || index < 1 || index > entries.length) {
      return undefined
    }
    return entries[index - 1]
  }

  /** 获取上一个目录（索引2，因为索引1是当前） */
  previous(project: string): string | undefined {
    return this.get(project, 2)
  }

  /** 检查目录是否存在于历史中 */
  contains(project: string, dir: string): boolean {
    const entries = this.entries.get(project)
    return entries ? entries.includes(dir) : false
  }

  /** 清除项目的历史 */
  clear(project: string): void {
    this.entries.delete(project)
    this.save()
  }

  /** 加载历史记录 */
  private load(): void {
    try {
      if (existsSync(HISTORY_FILE)) {
        const data = JSON.parse(readFileSync(HISTORY_FILE, 'utf-8'))
        if (data.entries && typeof data.entries === 'object') {
          // 过滤掉不存在的目录
          for (const [project, dirs] of Object.entries(data.entries)) {
            if (Array.isArray(dirs)) {
              const validDirs = (dirs as string[]).filter(dir => existsSync(dir))
              if (validDirs.length > 0) {
                this.entries.set(project, validDirs)
              }
            }
          }
          logger.info('Loaded directory history', {
            projects: this.entries.size,
            totalDirs: Array.from(this.entries.values()).reduce((sum, dirs) => sum + dirs.length, 0)
          })
        }
      }
    } catch (error) {
      logger.warn('Failed to load directory history', { error: String(error) })
    }
  }

  /** 保存历史记录 */
  private save(): void {
    try {
      if (!existsSync(CONFIG_DIR)) {
        mkdirSync(CONFIG_DIR, { recursive: true })
      }
      const data = {
        version: '1.0',
        updatedAt: new Date().toISOString(),
        entries: Object.fromEntries(this.entries)
      }
      writeFileSync(HISTORY_FILE, JSON.stringify(data, null, 2))
      logger.debug('Saved directory history')
    } catch (error) {
      logger.warn('Failed to save directory history', { error: String(error) })
    }
  }
}
