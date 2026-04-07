// Skill 注册表 - 扫描和管理 Claude Code skills

import { readdir, readFile, stat } from 'fs/promises'
import { join, basename } from 'path'
import { logger } from '../utils/logger.js'

/** Skill 定义 */
export interface Skill {
  name: string
  displayName: string
  description: string
  prompt: string
  source: string // 来源目录（全局或项目）
}

/** Skill 注册表 */
export class SkillRegistry {
  private dirs: string[] = []
  private cache: Skill[] | null = null

  /** 设置扫描目录 */
  setDirs(dirs: string[]): void {
    this.dirs = dirs.filter(Boolean)
    this.cache = null
  }

  /** 获取所有 skills */
  async listAll(): Promise<Skill[]> {
    if (this.cache !== null) {
      return this.cache
    }

    const result: Skill[] = []
    const seen = new Set<string>()

    for (const dir of this.dirs) {
      try {
        const entries = await readdir(dir, { withFileTypes: true })
        for (const entry of entries) {
          // 处理普通目录和软链接目录
          const isDir = entry.isDirectory()
          const isSymlink = entry.isSymbolicLink()
          if (!isDir && !isSymlink) continue

          const skillName = entry.name
          const lowerName = skillName.toLowerCase()
          if (seen.has(lowerName)) continue

          const skillPath = join(dir, skillName)
          const skill = await this.loadSkill(skillName, skillPath, dir)
          if (skill) {
            seen.add(lowerName)
            result.push(skill)
            logger.debug('Skill loaded', { name: skillName, source: dir, isSymlink })
          }
        }
      } catch (err) {
        // 目录不存在或无法读取，跳过
        logger.debug('Skill directory scan skipped', { dir, error: String(err) })
        continue
      }
    }

    logger.info('Skills scanned', { total: result.length, dirs: this.dirs })
    this.cache = result
    return result
  }

  /** 根据名称查找 skill */
  async resolve(name: string): Promise<Skill | null> {
    const skills = await this.listAll()
    const normalized = name.toLowerCase().replace(/-/g, '_')
    return skills.find(s => s.name.toLowerCase().replace(/-/g, '_') === normalized) || null
  }

  /** 清除缓存 */
  invalidate(): void {
    this.cache = null
  }

  /** 加载单个 skill */
  private async loadSkill(name: string, path: string, source: string): Promise<Skill | null> {
    const mdPath = join(path, 'SKILL.md')
    try {
      const content = await readFile(mdPath, 'utf-8')
      return parseSkillMD(name, content, source)
    } catch {
      return null
    }
  }
}

/** 解析 SKILL.md 文件 */
function parseSkillMD(name: string, raw: string, source: string): Skill | null {
  const content = raw.trim()
  if (!content) return null

  let frontmatter: Record<string, string> = {}
  let body = content

  // 解析 YAML frontmatter
  if (content.startsWith('---')) {
    const rest = content.slice(3)
    const endIdx = rest.indexOf('\n---')
    if (endIdx >= 0) {
      const fmBlock = rest.slice(0, endIdx)
      body = rest.slice(endIdx + 4).trim()
      frontmatter = parseFrontmatter(fmBlock)
    }
  }

  if (!body) return null

  // 提取描述
  let description = frontmatter.description || ''
  if (!description) {
    const firstLine = body.split('\n')[0].trim()
    description = firstLine.length > 80 ? firstLine.slice(0, 80) + '...' : firstLine
  }

  return {
    name,
    displayName: frontmatter.name || name,
    description,
    prompt: body,
    source, // 保留完整路径，由调用方决定如何展示
  }
}

/** 解析简单的 YAML frontmatter */
function parseFrontmatter(block: string): Record<string, string> {
  const result: Record<string, string> = {}
  const lines = block.split('\n')

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line || line.startsWith('#')) continue

    const colonIdx = line.indexOf(':')
    if (colonIdx < 0) continue

    const key = line.slice(0, colonIdx).trim()
    let value = line.slice(colonIdx + 1).trim()

    // 处理 YAML block scalar (>-, |-, >, |)
    if (value === '>-' || value === '|-' || value === '>' || value === '|') {
      const blockLines: string[] = []
      for (i++; i < lines.length; i++) {
        const next = lines[i]
        if (!next || (next[0] !== ' ' && next[0] !== '\t')) {
          i--
          break
        }
        blockLines.push(next.trim())
      }
      value = blockLines.join(' ')
    }

    // 去除引号
    value = value.replace(/^["']|["']$/g, '')
    if (key) {
      result[key.toLowerCase()] = value
    }
  }

  return result
}

/** 构建 skill 调用提示 */
export function buildSkillInvocationPrompt(skill: Skill, args: string[]): string {
  const name = skill.displayName || skill.name
  let prompt = `用户要求你执行以下 skill。\n\n## Skill: ${name}\n`

  if (skill.description) {
    prompt += `## 描述: ${skill.description}\n`
  }

  prompt += `\n## Skill 指令:\n${skill.prompt}`

  if (args.length > 0) {
    prompt += `\n\n## 用户参数:\n${args.join(' ')}`
  }

  prompt += '\n\n请按照上述 skill 指令完成任务。'
  return prompt
}
