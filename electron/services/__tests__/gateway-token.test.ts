/**
 * Gateway Token 哈希模块单测
 *
 * 覆盖：生成格式、哈希/校验往返、非法落盘值的处理，以及
 * 「缺失 / 损坏只能导向重新生成、绝不导向无校验」的红线。
 */

import { describe, expect, it } from 'vitest'
import {
  ensureGatewayToken,
  generateGatewayToken,
  hashGatewayToken,
  isGatewayTokenHash,
  verifyGatewayToken
} from '../gateway-token'

describe('generateGatewayToken', () => {
  it('生成 64 位 hex，且每次不同', () => {
    const a = generateGatewayToken()
    const b = generateGatewayToken()
    expect(a).toMatch(/^[0-9a-f]{64}$/)
    expect(b).toMatch(/^[0-9a-f]{64}$/)
    expect(a).not.toBe(b)
  })
})

describe('hashGatewayToken / verifyGatewayToken', () => {
  it('哈希格式合法且能校验回原 Token', () => {
    const token = generateGatewayToken()
    const hash = hashGatewayToken(token)
    expect(isGatewayTokenHash(hash)).toBe(true)
    expect(verifyGatewayToken(token, hash)).toBe(true)
  })

  it('同明文两次哈希因随机盐结果不同，但都能校验', () => {
    const token = generateGatewayToken()
    const h1 = hashGatewayToken(token)
    const h2 = hashGatewayToken(token)
    expect(h1).not.toBe(h2)
    expect(verifyGatewayToken(token, h1)).toBe(true)
    expect(verifyGatewayToken(token, h2)).toBe(true)
  })

  it('错误 Token 校验不通过', () => {
    const hash = hashGatewayToken(generateGatewayToken())
    expect(verifyGatewayToken(generateGatewayToken(), hash)).toBe(false)
    expect(verifyGatewayToken('', hash)).toBe(false)
  })

  it('落盘哈希被篡改后校验不通过', () => {
    const token = generateGatewayToken()
    const hash = hashGatewayToken(token)
    const tampered = hash.slice(0, -1) + (hash.endsWith('0') ? '1' : '0')
    expect(verifyGatewayToken(token, tampered)).toBe(false)
  })
})

describe('isGatewayTokenHash / verifyGatewayToken 对非法落盘值', () => {
  const invalidValues: unknown[] = [
    undefined,
    null,
    '',
    'plain-token-not-a-hash',
    'scrypt$zz$yy',
    'scrypt$abcd',
    'bcrypt$10$abcdefghijklmnopqrstuv',
    12345,
    { hash: 'x' }
  ]

  it.each(invalidValues)('isGatewayTokenHash(%s) 为 false', (value) => {
    expect(isGatewayTokenHash(value)).toBe(false)
  })

  it.each(invalidValues)('verifyGatewayToken 对非法落盘值 %s 一律 false（红线：绝不放行）', (value) => {
    expect(verifyGatewayToken(generateGatewayToken(), value)).toBe(false)
  })
})

describe('ensureGatewayToken', () => {
  it('落盘哈希合法时复用，generatedToken 为 null（重启复用同一 Token）', () => {
    const existing = hashGatewayToken(generateGatewayToken())
    const ensured = ensureGatewayToken(existing)
    expect(ensured.hash).toBe(existing)
    expect(ensured.generatedToken).toBeNull()
  })

  it.each([undefined, null, '', 'corrupted-value', 42])(
    '落盘值缺失 / 损坏（%s）时生成新 Token 并给出其哈希，不抛错',
    (value) => {
      const ensured = ensureGatewayToken(value)
      expect(ensured.generatedToken).toMatch(/^[0-9a-f]{64}$/)
      expect(isGatewayTokenHash(ensured.hash)).toBe(true)
      expect(verifyGatewayToken(ensured.generatedToken!, ensured.hash)).toBe(true)
    }
  )
})
