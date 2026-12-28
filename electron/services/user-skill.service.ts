/**
 * 用户技能服务
 * 管理用户自定义的 SKILL.md 文件，支持 Claude Skill 标准
 */
import { app, shell } from 'electron'
import * as fs from 'fs'
import * as path from 'path'
import { createLogger } from '../utils/logger'
import { listSkillEnvNames } from './credential.service'
import { sortSkillsByName } from '@sailfish/shared-types'

const log = createLogger('UserSkill')

export { USER_SKILL_ID_PREFIX, toUserSkillId, parseUserSkillId } from '@sailfish/shared-types'

/** ClawHub 兼容的运行环境声明 */
export interface SkillRequires {
  /** 需要的可执行文件（如 ["uv"], ["node", "npx"]） */
  bins?: string[]
  /** 需要的环境变量（如 ["API_KEY"]） */
  env?: string[]
}

/** 技能单个 env key 的配置状态 */
export interface SkillEnvStatus {
  name: string
  configured: boolean
}

/**
 * 用户技能定义
 */
export interface UserSkill {
  /** 技能 ID（目录名或文件名，不含扩展名） */
  id: string
  /** 技能名称 */
  name: string
  /** 技能描述 */
  description: string
  /** 版本号 */
  version?: string
  /** 是否启用 */
  enabled: boolean
  /** 技能内容（Markdown 正文，不含 frontmatter） */
  content: string
  /** 文件路径 */
  filePath: string
  /** 技能目录路径（目录形式为目录本身，文件形式为所在目录） */
  baseDir: string
  /** 最后修改时间 */
  lastModified: number
  /** 技能来源 */
  source?: 'sailfish' | 'clawhub' | 'skillhub'
  /** 作者 */
  author?: string
  /** 权限声明 */
  permissions?: string[]
  /** 技能命令列表（ClawHub 兼容，如 ["/stock - Analyze a stock"]） */
  commands?: string[]
  /** 运行环境要求（ClawHub 兼容） */
  requires?: SkillRequires
  /** 技能目录下的附属文件（相对路径，不含 SKILL.md 和元数据文件） */
  files?: string[]
}

/**
 * YAML Frontmatter 解析结果
 */
interface SkillFrontmatter {
  name?: string
  description?: string
  version?: string
  enabled?: boolean
  author?: string
  source?: string
  permissions?: string[]
  commands?: string[]
  metadata?: Record<string, unknown>
}

/**
 * 用户技能服务类
 */
export class UserSkillService {
  private skillsDir: string
  private cachedSkills: UserSkill[] | null = null

  constructor() {
    // 使用 app.getPath('userData') 获取用户数据目录
    this.skillsDir = path.join(app.getPath('userData'), 'skills')
    this.ensureSkillsDir()
  }

  /**
   * 确保 skills 目录存在
   */
  private ensureSkillsDir(): void {
    if (!fs.existsSync(this.skillsDir)) {
      fs.mkdirSync(this.skillsDir, { recursive: true })
      log.info(`Created skills directory: ${this.skillsDir}`)
    }
  }

  /**
   * 获取 skills 目录路径
   */
  getSkillsDir(): string {
    return this.skillsDir
  }

  /**
   * 在系统文件管理器中打开 skills 目录
   */
  async openSkillsFolder(): Promise<void> {
    this.ensureSkillsDir()
    await shell.openPath(this.skillsDir)
  }

  /**
   * 解析 YAML frontmatter
   * 格式: ---\nkey: value\n--- (支持 YAML 列表)
   */
  private parseFrontmatter(content: string): { frontmatter: SkillFrontmatter; body: string } {
    const frontmatterRegex = /^---\s*\n([\s\S]*?)\n---\s*(?:\n([\s\S]*))?$/
    const match = content.match(frontmatterRegex)

    if (!match) {
      return { frontmatter: {}, body: content }
    }

    const yamlStr = match[1]
    const body = match[2] || ''

    const frontmatter: SkillFrontmatter = {}
    const lines = yamlStr.split('\n')

    let currentKey = ''
    const listKeys = new Set(['permissions', 'commands'])
    // 收集 metadata 的多行 JSON/YAML 块
    let metadataLines: string[] = []
    let collectingMetadata = false

    for (const line of lines) {
      // 如果当前在收集 metadata 块（多行 JSON/YAML），累积缩进行
      if (collectingMetadata) {
        if (line.startsWith(' ') || line.startsWith('\t') || line.trim() === '') {
          metadataLines.push(line)
          continue
        }
        // 遇到非缩进行，结束 metadata 收集，尝试解析
        const jsonStr = metadataLines.join('\n').trim()
        try { frontmatter.metadata = JSON.parse(jsonStr) } catch { /* ignore */ }
        collectingMetadata = false
        metadataLines = []
      }

      // YAML 列表项（  - value）
      const listItemMatch = line.match(/^\s+-\s+(.+)$/)
      if (listItemMatch && listKeys.has(currentKey)) {
        const listField = currentKey as 'permissions' | 'commands'
        if (!frontmatter[listField]) frontmatter[listField] = []
        frontmatter[listField]!.push(listItemMatch[1].trim())
        continue
      }

      const colonIndex = line.indexOf(':')
      if (colonIndex > 0 && !line.startsWith(' ') && !line.startsWith('\t')) {
        const key = line.substring(0, colonIndex).trim().toLowerCase()
        let value = line.substring(colonIndex + 1).trim()

        if ((value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))) {
          value = value.slice(1, -1)
        }

        currentKey = key

        switch (key) {
          case 'name':
            frontmatter.name = value
            break
          case 'description':
            frontmatter.description = value
            break
          case 'version':
            frontmatter.version = value
            break
          case 'enabled':
            frontmatter.enabled = value.toLowerCase() !== 'false'
            break
          case 'author':
            frontmatter.author = value
            break
          case 'source':
            frontmatter.source = value
            break
          case 'permissions':
          case 'commands':
            if (value.startsWith('[') && value.endsWith(']')) {
              frontmatter[key] = value.slice(1, -1).split(',').map(s => s.trim()).filter(Boolean)
            }
            break
          case 'metadata':
            if (value) {
              try { frontmatter.metadata = JSON.parse(value) } catch { /* ignore */ }
            } else {
              // 值为空，metadata 对象在下方的缩进行里
              collectingMetadata = true
              metadataLines = []
            }
            break
        }
      }
    }

    // 处理文件末尾还在收集中的 metadata 块
    if (collectingMetadata && metadataLines.length > 0) {
      const jsonStr = metadataLines.join('\n').trim()
      try { frontmatter.metadata = JSON.parse(jsonStr) } catch { /* ignore */ }
    }

    return { frontmatter, body }
  }

  /**
   * 扫描 skills 目录，解析所有 SKILL.md 文件
   */
  scanSkills(): UserSkill[] {
    this.ensureSkillsDir()
    const skills: UserSkill[] = []

    try {
      const entries = fs.readdirSync(this.skillsDir, { withFileTypes: true })

      for (const entry of entries) {
        const entryPath = path.join(this.skillsDir, entry.name)
        let isDir = entry.isDirectory()
        let isFile = entry.isFile()

        // 兼容目录/文件软链接及 Windows Junction（Node Dirent 对符号链接 isDirectory()/isFile() 均为 false）
        if (entry.isSymbolicLink()) {
          try {
            const targetStat = fs.statSync(entryPath)
            isDir = targetStat.isDirectory()
            isFile = targetStat.isFile()
          } catch {
            // 悬空或不可访问的软链接静默跳过，避免中断其余技能扫描
            continue
          }
        }

        if (isDir) {
          // 目录形式：查找 SKILL.md
          const skillMdPath = path.join(entryPath, 'SKILL.md')
          if (fs.existsSync(skillMdPath)) {
            const skill = this.parseSkillFile(entry.name, skillMdPath)
            if (skill) {
              skills.push(skill)
            }
          }
        } else if (isFile && entry.name.endsWith('.md')) {
          // 文件形式：直接解析 .md 文件
          const skill = this.parseSkillFile(
            entry.name.replace(/\.md$/, ''),
            entryPath
          )
          if (skill) {
            skills.push(skill)
          }
        }
      }
    } catch (error) {
      log.error('Error scanning skills directory:', error)
    }

    // 按名称拼音排序（前后端、命令行同一把尺，见 skill-order）
    const sorted = sortSkillsByName(skills, s => s.name)
    
    // 缓存结果
    this.cachedSkills = sorted
    
    log.info(`Scanned ${sorted.length} skills`)
    return sorted
  }

  /**
   * 解析单个技能文件
   */
  private parseSkillFile(id: string, filePath: string): UserSkill | null {
    try {
      const content = fs.readFileSync(filePath, 'utf-8')
      const stats = fs.statSync(filePath)
      const { frontmatter, body } = this.parseFrontmatter(content)

      const baseDir = path.dirname(filePath)

      const skill: UserSkill = {
        id,
        name: frontmatter.name || id,
        description: frontmatter.description || '',
        version: frontmatter.version,
        enabled: frontmatter.enabled !== false,
        content: body.trim(),
        filePath,
        baseDir,
        lastModified: stats.mtimeMs,
        author: frontmatter.author,
        permissions: frontmatter.permissions,
        commands: frontmatter.commands,
      }

      // 从 metadata.clawdbot.requires 或 metadata.openclaw.requires 提取运行环境要求
      if (frontmatter.metadata) {
        const meta = frontmatter.metadata as Record<string, unknown>
        // 兼容 clawdbot（本地技能）和 openclaw（clawhub 技能）两种命名空间
        const namespace = (meta.clawdbot ?? meta.openclaw) as Record<string, unknown> | undefined
        if (namespace?.requires) {
          const req = namespace.requires as Record<string, unknown>
          skill.requires = {
            bins: Array.isArray(req.bins) ? req.bins : undefined,
            env: Array.isArray(req.env) ? req.env : undefined,
          }
        }
      }

      // 扫描技能目录下的附属文件
      skill.files = this.listSkillFiles(baseDir, filePath)

      // 社区市场安装时会落下元数据文件，用来记住来源
      const originMeta = this.readOriginMeta(baseDir)
      if (originMeta) {
        skill.source = originMeta.source
        if (originMeta.author && !skill.author) skill.author = originMeta.author
        if (originMeta.permissions && !skill.permissions) skill.permissions = originMeta.permissions
      } else if (frontmatter.source === 'clawhub' || frontmatter.source === 'skillhub') {
        skill.source = frontmatter.source
      }

      return skill
    } catch (error) {
      log.error(`Error parsing skill file ${filePath}:`, error)
      return null
    }
  }

  /**
   * 读社区市场留下的来源记录。ClawHub 与 SkillHub 各写各的文件。
   */
  private readOriginMeta(baseDir: string): {
    source: 'clawhub' | 'skillhub'
    author?: string
    permissions?: string[]
  } | null {
    const candidates: Array<{ file: string; fallback: 'clawhub' | 'skillhub' }> = [
      { file: 'clawhub.meta.json', fallback: 'clawhub' },
      { file: 'skillhub.meta.json', fallback: 'skillhub' },
    ]
    for (const candidate of candidates) {
      const metaPath = path.join(baseDir, candidate.file)
      if (!fs.existsSync(metaPath)) continue
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as Record<string, unknown>
        const source = meta.source === 'skillhub' || meta.source === 'clawhub'
          ? meta.source
          : candidate.fallback
        return {
          source,
          author: typeof meta.author === 'string' ? meta.author : undefined,
          permissions: Array.isArray(meta.permissions)
            ? meta.permissions.filter((item): item is string => typeof item === 'string')
            : undefined,
        }
      } catch {
        return { source: candidate.fallback }
      }
    }
    return null
  }

  /**
   * 列出技能目录下的附属文件（相对路径）
   * 排除 SKILL.md、元数据文件和隐藏文件
   */
  private listSkillFiles(baseDir: string, skillFilePath: string): string[] {
    const EXCLUDED = new Set(['SKILL.md', 'clawhub.meta.json', 'skillhub.meta.json', '_meta.json', '_skillhub_meta.json', '.DS_Store'])
    const files: string[] = []
    // 记录已遍历的真实目录路径，避免符号链接成环引发无限递归
    const visitedDirs = new Set<string>()
    try {
      visitedDirs.add(fs.realpathSync(baseDir))
    } catch {
      visitedDirs.add(path.resolve(baseDir))
    }

    const walk = (dir: string, prefix: string) => {
      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true })
        for (const entry of entries) {
          if (entry.name.startsWith('.')) continue
          const fullPath = path.join(dir, entry.name)
          const rel = prefix ? `${prefix}/${entry.name}` : entry.name
          let isDir = entry.isDirectory()
          let isFile = entry.isFile()

          if (entry.isSymbolicLink()) {
            try {
              const targetStat = fs.statSync(fullPath)
              isDir = targetStat.isDirectory()
              isFile = targetStat.isFile()
            } catch {
              continue
            }
          }

          if (isDir) {
            let realDir: string
            try {
              realDir = fs.realpathSync(fullPath)
            } catch {
              continue
            }
            if (visitedDirs.has(realDir)) continue
            visitedDirs.add(realDir)
            walk(fullPath, rel)
          } else if (isFile && (!EXCLUDED.has(entry.name) || prefix)) {
            files.push(rel)
          }
        }
      } catch { /* ignore */ }
    }

    // 目录形式的技能才扫描附属文件；单 .md 文件形式没有附属文件
    if (path.basename(skillFilePath) === 'SKILL.md') {
      walk(baseDir, '')
    }

    return files
  }

  /**
   * 获取所有技能（使用缓存）
   */
  getAllSkills(): UserSkill[] {
    if (this.cachedSkills === null) {
      return this.scanSkills()
    }
    return this.cachedSkills
  }

  /**
   * 获取已启用的技能
   */
  getEnabledSkills(): UserSkill[] {
    return this.getAllSkills().filter(s => s.enabled)
  }

  /**
   * 获取单个技能
   */
  getSkill(skillId: string): UserSkill | undefined {
    return this.getAllSkills().find(s => s.id === skillId)
  }

  /**
   * 获取技能完整内容（已替换 {baseDir} 占位符）
   */
  getSkillContent(skillId: string): string | null {
    const skill = this.getSkill(skillId)
    if (!skill) {
      return null
    }

    try {
      const content = fs.readFileSync(skill.filePath, 'utf-8')
      const { body } = this.parseFrontmatter(content)
      return this.resolveBaseDir(body.trim(), skill.baseDir)
    } catch (error) {
      log.error('Error reading skill content:', error)
      return this.resolveBaseDir(skill.content, skill.baseDir)
    }
  }

  /**
   * 替换内容中的 {baseDir} 占位符为实际路径（ClawHub 兼容）
   */
  private resolveBaseDir(content: string, baseDir: string): string {
    if (!content.includes('{baseDir}')) return content
    return content.replace(/\{baseDir\}/g, baseDir)
  }

  /**
   * 启用/禁用技能
   */
  toggleSkill(skillId: string, enabled: boolean): boolean {
    const skill = this.getSkill(skillId)
    if (!skill) {
      log.warn(`Skill not found: ${skillId}`)
      return false
    }

    try {
      // 读取原始文件内容
      const originalContent = fs.readFileSync(skill.filePath, 'utf-8')
      
      // 检查是否有 frontmatter
      const frontmatterRegex = /^(---\s*\n)([\s\S]*?)(\n---)/
      const match = originalContent.match(frontmatterRegex)
      
      let newContent: string
      
      if (match) {
        // 有 frontmatter，更新或添加 enabled 字段
        const yamlContent = match[2]
        const enabledRegex = /^enabled\s*:\s*.*/m
        
        if (enabledRegex.test(yamlContent)) {
          // 更新已有的 enabled 字段
          const newYaml = yamlContent.replace(enabledRegex, `enabled: ${enabled}`)
          newContent = originalContent.replace(frontmatterRegex, `$1${newYaml}$3`)
        } else {
          // 添加 enabled 字段
          const newYaml = yamlContent.trimEnd() + `\nenabled: ${enabled}`
          newContent = originalContent.replace(frontmatterRegex, `$1${newYaml}$3`)
        }
      } else {
        // 没有 frontmatter，添加一个
        newContent = `---\nenabled: ${enabled}\n---\n\n${originalContent}`
      }

      // 写回文件
      fs.writeFileSync(skill.filePath, newContent, 'utf-8')

      // 清除缓存以强制重新扫描
      this.cachedSkills = null

      log.info(`Toggled skill ${skillId} to ${enabled ? 'enabled' : 'disabled'}`)
      return true
    } catch (error) {
      log.error(`Error toggling skill ${skillId}:`, error)
      return false
    }
  }

  /**
   * 构建技能摘要列表（用于渐进式加载）
   * 只返回技能的 ID、名称和描述，不包含完整内容
   */
  buildSkillsSummary(): string {
    const enabledSkills = this.getEnabledSkills()
    
    if (enabledSkills.length === 0) {
      return ''
    }

    const lines: string[] = [`# 用户技能\n\n有 ${enabledSkills.length} 个用户技能可用，用 skill 工具 load/unload。收到任务后先判断是否有相关技能，有则先加载再执行。\n`]

    for (const s of enabledSkills) {
      const hasScripts = s.files && s.files.length > 0
      let entry = `- \`${s.id}\`: ${s.name}`
      if (s.description) entry += ` — ${s.description}`
      if (hasScripts) entry += ' 📦'
      if (s.commands && s.commands.length > 0) {
        entry += `\n  命令: ${s.commands.join(', ')}`
      }
      lines.push(entry)
    }

    return lines.join('\n')
  }

  /**
   * 构建 prompt 注入内容（完整版，保留用于向后兼容）
   * 将已启用的技能格式化为 system prompt 片段
   * @deprecated 请使用 buildSkillsSummary() 实现渐进式加载
   */
  buildPromptInjection(): string {
    const enabledSkills = this.getEnabledSkills()
    
    if (enabledSkills.length === 0) {
      return ''
    }

    const sections: string[] = []
    sections.push('## 用户技能')
    sections.push('')
    sections.push('以下是用户定义的技能，请在相关场景下参考使用：')
    sections.push('')

    for (const skill of enabledSkills) {
      sections.push(`### ${skill.name}`)
      if (skill.description) {
        sections.push(`> ${skill.description}`)
        sections.push('')
      }
      sections.push(skill.content)
      sections.push('')
    }

    return sections.join('\n')
  }

  /**
   * 刷新技能列表（清除缓存并重新扫描）
   */
  refresh(): UserSkill[] {
    this.cachedSkills = null
    return this.scanSkills()
  }

  /**
   * 获取技能的 env key 配置状态。
   * 把技能 `requires.env` 声明的 key 与凭证服务里已存的 key 对比，
   * 返回每个 key 是否已配置，供 UI 和 Agent 判断缺少哪些 key。
   *
   * 大小写：credential 层统一大写存储（见 credential.service.ts 迁移），
   * 这里比较时按大写归一，但返回给 UI 的 name 保留 SKILL.md 声明的原始大小写。
   */
  async getSkillEnvStatus(skillId: string): Promise<SkillEnvStatus[]> {
    const skill = this.getSkill(skillId)
    const declaredEnvs = skill?.requires?.env ?? []
    const configuredNames = new Set(
      (await listSkillEnvNames(skillId)).map(n => n.toUpperCase())
    )
    return declaredEnvs.map(name => ({
      name,
      configured: configuredNames.has(name.toUpperCase()),
    }))
  }

  /**
   * 解析目录项的真实类型（兼容符号链接与 Windows Junction）。
   * 悬空或不可访问的符号链接返回 null，由调用方安全跳过。
   */
  private resolveEntryType(entry: fs.Dirent, fullPath: string): { isDir: boolean; isFile: boolean } | null {
    if (!entry.isSymbolicLink()) {
      return { isDir: entry.isDirectory(), isFile: entry.isFile() }
    }
    try {
      const targetStat = fs.statSync(fullPath)
      return { isDir: targetStat.isDirectory(), isFile: targetStat.isFile() }
    } catch {
      return null
    }
  }

  /**
   * 复制 skills 目录到指定路径（用于备份）
   */
  copySkillsTo(destPath: string): { success: boolean; count: number; error?: string } {
    try {
      this.ensureSkillsDir()
      
      // 检查源目录是否为空
      const entries = fs.readdirSync(this.skillsDir)
      if (entries.length === 0) {
        return { success: true, count: 0 }
      }

      // 创建目标目录
      if (!fs.existsSync(destPath)) {
        fs.mkdirSync(destPath, { recursive: true })
      }

      let count = 0
      // 记录当前递归链路上的真实目录路径，防止符号链接成环引发无限递归
      const activeDirs = new Set<string>()
      try {
        activeDirs.add(fs.realpathSync(this.skillsDir))
      } catch {
        activeDirs.add(path.resolve(this.skillsDir))
      }
      
      // 递归复制（悬空软链接与循环目录软链接安全跳过）
      const copyRecursive = (src: string, dest: string) => {
        let stats: fs.Stats
        try {
          stats = fs.statSync(src)
        } catch {
          return
        }
        
        if (stats.isDirectory()) {
          let realDir: string
          try {
            realDir = fs.realpathSync(src)
          } catch {
            return
          }
          if (activeDirs.has(realDir)) return

          activeDirs.add(realDir)
          try {
            if (!fs.existsSync(dest)) {
              fs.mkdirSync(dest, { recursive: true })
            }
            const items = fs.readdirSync(src)
            for (const item of items) {
              copyRecursive(path.join(src, item), path.join(dest, item))
            }
          } finally {
            activeDirs.delete(realDir)
          }
        } else if (stats.isFile()) {
          fs.copyFileSync(src, dest)
          count++
        }
      }

      for (const entry of entries) {
        copyRecursive(
          path.join(this.skillsDir, entry),
          path.join(destPath, entry)
        )
      }

      log.info(`Copied ${count} files to ${destPath}`)
      return { success: true, count }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Copy failed'
      log.error('Error copying skills:', error)
      return { success: false, count: 0, error: errorMsg }
    }
  }

  /**
   * 从指定路径导入 skills（用于恢复备份）
   * 同名 skill 保留现有，不覆盖
   */
  importSkillsFrom(srcPath: string): { success: boolean; imported: number; skipped: number; error?: string } {
    try {
      if (!fs.existsSync(srcPath)) {
        return { success: true, imported: 0, skipped: 0 }
      }

      this.ensureSkillsDir()

      const entries = fs.readdirSync(srcPath, { withFileTypes: true })
      const activeDirs = new Set<string>()
      try {
        activeDirs.add(fs.realpathSync(srcPath))
      } catch {
        activeDirs.add(path.resolve(srcPath))
      }

      let imported = 0
      let skipped = 0

      for (const entry of entries) {
        const srcEntryPath = path.join(srcPath, entry.name)
        const destEntryPath = path.join(this.skillsDir, entry.name)

        // 如果目标已存在，跳过
        if (fs.existsSync(destEntryPath)) {
          log.info(`Skipped existing: ${entry.name}`)
          skipped++
          continue
        }

        const resolved = this.resolveEntryType(entry, srcEntryPath)
        if (!resolved) continue

        // 复制（兼容目录/文件软链接与 Windows Junction）
        if (resolved.isDir) {
          this.copyDirRecursive(srcEntryPath, destEntryPath, activeDirs)
          imported++
        } else if (resolved.isFile) {
          fs.copyFileSync(srcEntryPath, destEntryPath)
          imported++
        }
      }

      // 清除缓存
      this.cachedSkills = null

      log.info(`Imported ${imported}, skipped ${skipped}`)
      return { success: true, imported, skipped }
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Import failed'
      log.error('Error importing skills:', error)
      return { success: false, imported: 0, skipped: 0, error: errorMsg }
    }
  }

  /**
   * 递归复制目录（兼容软链接并防循环目录递归）
   */
  private copyDirRecursive(src: string, dest: string, activeDirs: Set<string> = new Set()): void {
    let realSrc: string
    try {
      realSrc = fs.realpathSync(src)
    } catch {
      return
    }
    if (activeDirs.has(realSrc)) return

    activeDirs.add(realSrc)
    try {
      fs.mkdirSync(dest, { recursive: true })
      const items = fs.readdirSync(src, { withFileTypes: true })
      
      for (const item of items) {
        const srcPath = path.join(src, item.name)
        const destPath = path.join(dest, item.name)
        const resolved = this.resolveEntryType(item, srcPath)
        if (!resolved) continue
        
        if (resolved.isDir) {
          this.copyDirRecursive(srcPath, destPath, activeDirs)
        } else if (resolved.isFile) {
          fs.copyFileSync(srcPath, destPath)
        }
      }
    } finally {
      activeDirs.delete(realSrc)
    }
  }
}

// 单例实例
let userSkillServiceInstance: UserSkillService | null = null

/**
 * 获取 UserSkillService 实例
 */
export function getUserSkillService(): UserSkillService {
  if (!userSkillServiceInstance) {
    userSkillServiceInstance = new UserSkillService()
  }
  return userSkillServiceInstance
}
