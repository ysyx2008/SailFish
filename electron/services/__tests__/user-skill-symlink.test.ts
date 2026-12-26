/**
 * UserSkillService 符号链接与附属文件扫描回归测试
 *
 * Node.js 的 fs.readdirSync(..., { withFileTypes: true }) 对符号链接与 Windows
 * 目录联接（Junction）均返回 isDirectory() === false、isSymbolicLink() === true。
 * 本测试验证：
 * - 整个技能目录为符号链接时可被 scanSkills() 发现并列出附属文件；
 * - 技能内 SKILL.md 与 references/ 子目录为符号链接时可正确递归列出附属文件；
 * - 独立 .md 文件符号链接可被扫描；
 * - 悬空符号链接与循环目录符号链接均安全跳过、不抛错也不死循环。
 */

import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const state = vi.hoisted(() => ({ userDataDir: '' }))

vi.mock('electron', () => ({
  app: {
    getPath: () => state.userDataDir,
  },
  shell: {
    openPath: vi.fn(),
  },
}))

vi.mock('../credential.service', () => ({
  listSkillEnvNames: vi.fn().mockResolvedValue([]),
}))

import { UserSkillService } from '../user-skill.service'

const SAMPLE_SKILL_MD = `---
name: ego-browser
description: Browser automation skill
version: "2.3.1"
---

# ego-browser

Run \`ego-browser skill\`.
`

describe('UserSkillService symlink scanning', () => {
  let rootDir: string
  let skillsDir: string
  let externalDir: string

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sailfish-skill-symlink-'))
    state.userDataDir = path.join(rootDir, 'userData')
    skillsDir = path.join(state.userDataDir, 'skills')
    externalDir = path.join(rootDir, 'external')
    fs.mkdirSync(skillsDir, { recursive: true })
    fs.mkdirSync(externalDir, { recursive: true })
  })

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true })
  })

  it('discovers a symlinked skill directory and lists nested reference files', () => {
    const extSkill = path.join(externalDir, 'ego-skills')
    fs.mkdirSync(path.join(extSkill, 'references'), { recursive: true })
    fs.writeFileSync(path.join(extSkill, 'SKILL.md'), SAMPLE_SKILL_MD, 'utf-8')
    fs.writeFileSync(path.join(extSkill, 'references', 'install.md'), '# Install', 'utf-8')
    fs.writeFileSync(path.join(extSkill, 'references', 'mcp.md'), '# MCP', 'utf-8')

    fs.symlinkSync(extSkill, path.join(skillsDir, 'ego-browser'), 'dir')

    const svc = new UserSkillService()
    const skills = svc.scanSkills()
    expect(skills).toHaveLength(1)
    expect(skills[0].id).toBe('ego-browser')
    expect(skills[0].name).toBe('ego-browser')
    expect(skills[0].version).toBe('2.3.1')
    expect(skills[0].files?.sort()).toEqual(['references/install.md', 'references/mcp.md'])
  })

  it('recurses into symlinked subdirectories and reads symlinked SKILL.md', () => {
    const extRefs = path.join(externalDir, 'shared-refs')
    fs.mkdirSync(extRefs, { recursive: true })
    fs.writeFileSync(path.join(extRefs, 'guide.md'), '# Guide', 'utf-8')
    const extMd = path.join(externalDir, 'SKILL.md')
    fs.writeFileSync(extMd, SAMPLE_SKILL_MD, 'utf-8')

    const localSkill = path.join(skillsDir, 'hybrid-skill')
    fs.mkdirSync(localSkill, { recursive: true })
    fs.symlinkSync(extMd, path.join(localSkill, 'SKILL.md'), 'file')
    fs.symlinkSync(extRefs, path.join(localSkill, 'references'), 'dir')

    const svc = new UserSkillService()
    const skills = svc.scanSkills()
    expect(skills).toHaveLength(1)
    expect(skills[0].id).toBe('hybrid-skill')
    expect(skills[0].files).toEqual(['references/guide.md'])
  })

  it('discovers a symlinked standalone .md skill file', () => {
    const extMd = path.join(externalDir, 'quick-note.md')
    fs.writeFileSync(extMd, '---\nname: quick-note\ndescription: Note\n---\n\nBody\n', 'utf-8')
    fs.symlinkSync(extMd, path.join(skillsDir, 'quick-note.md'), 'file')

    const svc = new UserSkillService()
    const skills = svc.scanSkills()
    expect(skills).toHaveLength(1)
    expect(skills[0].id).toBe('quick-note')
    expect(skills[0].files).toEqual([])
  })

  it('skips broken symlinks and guards against circular directory symlinks', () => {
    const validSkill = path.join(skillsDir, 'cycle-skill')
    const subDir = path.join(validSkill, 'references')
    fs.mkdirSync(subDir, { recursive: true })
    fs.writeFileSync(path.join(validSkill, 'SKILL.md'), SAMPLE_SKILL_MD, 'utf-8')
    fs.writeFileSync(path.join(subDir, 'doc.md'), '# Doc', 'utf-8')
    // 目录内循环软链接指向技能根目录 + 悬空软链接
    fs.symlinkSync(validSkill, path.join(subDir, 'loop-back'), 'dir')
    fs.symlinkSync(path.join(externalDir, 'does-not-exist'), path.join(subDir, 'broken.md'), 'file')
    fs.symlinkSync(path.join(externalDir, 'missing-skill'), path.join(skillsDir, 'broken-skill'), 'dir')

    const svc = new UserSkillService()
    const skills = svc.scanSkills()
    expect(skills).toHaveLength(1)
    expect(skills[0].id).toBe('cycle-skill')
    expect(skills[0].files).toEqual(['references/doc.md'])
  })
})
