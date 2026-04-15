// 日志工具

import { createWriteStream, mkdirSync, existsSync, statSync, renameSync } from 'fs'
import { dirname, resolve } from 'path'
import { homedir } from 'os'

/** 日志级别 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

/** 日志配置 */
export interface LoggerConfig {
  level?: LogLevel
  file?: string
  maxSize?: number // bytes
}

/** 级别优先级 */
const levelPriority: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
}

/** 级别颜色（终端） */
const levelColors: Record<LogLevel, string> = {
  debug: '\x1b[36m', // cyan
  info: '\x1b[32m',  // green
  warn: '\x1b[33m',  // yellow
  error: '\x1b[31m', // red
}

const resetColor = '\x1b[0m'

/** 日志条目（环形缓冲区用） */
export interface LogEntry {
  time: string
  level: LogLevel
  line: string
}

/** 日志记录器 */
class Logger {
  private level: LogLevel
  private file?: string
  private maxSize: number
  private fileStream?: ReturnType<typeof createWriteStream>
  private currentSize: number = 0
  /** 内存环形缓冲区 */
  private ringBuffer: LogEntry[] = []
  private ringMaxSize = 500

  constructor(config: LoggerConfig = {}) {
    this.level = config.level || 'info'
    this.maxSize = config.maxSize || 10 * 1024 * 1024 // 默认 10MB

    if (config.file) {
      this.setFile(config.file)
    }
  }

  /** 设置日志级别 */
  setLevel(level: LogLevel): void {
    this.level = level
  }

  /** 设置日志文件 */
  setFile(file: string): void {
    this.file = file
    const dir = dirname(file)
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
    }

    // 检查现有文件大小
    try {
      const stats = statSync(file)
      this.currentSize = stats.size
    } catch {
      this.currentSize = 0
    }

    this.fileStream = createWriteStream(file, { flags: 'a' })
  }

  /** 检查是否需要轮转 */
  private checkRotate(): void {
    if (!this.file || this.currentSize < this.maxSize) return

    try {
      const backup = this.file + '.1'
      if (existsSync(backup)) {
        renameSync(backup, backup + '.bak')
      }
      renameSync(this.file, backup)

      // 重新创建文件流
      this.fileStream?.end()
      this.fileStream = createWriteStream(this.file, { flags: 'a' })
      this.currentSize = 0
    } catch (err) {
      // 忽略轮转错误
    }
  }

  /** 格式化时间 */
  private formatTime(): string {
    return new Date().toISOString().replace('T', ' ').slice(0, 19)
  }

  /** 格式化消息 */
  private formatMessage(level: LogLevel, msg: string, attrs?: Record<string, unknown>): string {
    const time = this.formatTime()
    let line = `${time} [${level.toUpperCase()}] ${msg}`

    if (attrs && Object.keys(attrs).length > 0) {
      const attrStr = Object.entries(attrs)
        .map(([k, v]) => `${k}=${this.formatValue(v)}`)
        .join(' ')
      line += ` ${attrStr}`
    }

    return line
  }

  /** 格式化值 */
  private formatValue(v: unknown): string {
    if (typeof v === 'string') return v
    if (v === null) return 'null'
    if (v === undefined) return 'undefined'
    return JSON.stringify(v)
  }

  /** 输出日志 */
  private log(level: LogLevel, msg: string, attrs?: Record<string, unknown>): void {
    const line = this.formatMessage(level, msg, attrs)
    const time = this.formatTime()

    // 写入环形缓冲区（不受 level 过滤影响，全量记录）
    if (this.ringBuffer.length >= this.ringMaxSize) {
      this.ringBuffer.shift()
    }
    this.ringBuffer.push({ time, level, line })

    if (levelPriority[level] < levelPriority[this.level]) return

    // 输出到终端（带颜色）
    const colorLine = `${levelColors[level]}${line}${resetColor}`
    console.log(colorLine)

    // 输出到文件（无颜色）
    if (this.fileStream) {
      this.checkRotate()
      this.fileStream.write(line + '\n')
      this.currentSize += line.length + 1
    }
  }

  debug(msg: string, attrs?: Record<string, unknown>): void {
    this.log('debug', msg, attrs)
  }

  info(msg: string, attrs?: Record<string, unknown>): void {
    this.log('info', msg, attrs)
  }

  warn(msg: string, attrs?: Record<string, unknown>): void {
    this.log('warn', msg, attrs)
  }

  error(msg: string, attrs?: Record<string, unknown>): void {
    this.log('error', msg, attrs)
  }

  /** 关闭日志 */
  close(): void {
    this.fileStream?.end()
  }

  /** 获取最近的日志条目，按级别过滤 */
  getRecentLogs(minLevel: LogLevel = 'info', limit = 50): LogEntry[] {
    const minPriority = levelPriority[minLevel]
    return this.ringBuffer
      .filter(e => levelPriority[e.level] >= minPriority)
      .slice(-limit)
  }

  /** 清空环形缓冲区 */
  clearBuffer(): void {
    this.ringBuffer = []
  }
}

/** 全局日志实例 */
export const logger = new Logger()

/** 初始化日志 */
export function initLogger(config: LoggerConfig = {}): void {
  if (config.level) logger.setLevel(config.level)

  // 支持环境变量配置日志文件
  const logFile = config.file || process.env.CC_LOG_FILE
  if (logFile) {
    const expanded = logFile.replace('~', homedir())
    logger.setFile(resolve(expanded))
  }
}
