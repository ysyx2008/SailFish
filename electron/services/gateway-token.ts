/**
 * Gateway 访问 Token 的生成与哈希校验
 *
 * 落盘只存 scrypt 哈希（参照 code-server / Jupyter 的口径，用 Node 内置
 * crypto 实现，不引第三方依赖）。Token 明文只在生成 / 重新生成的当次
 * 进程内由调用方持有，重启后不可恢复，只能重新生成。
 *
 * 红线：任何输入（缺失、损坏、被篡改）都不得导向「无校验」状态——
 * 校验函数对非法哈希一律返回 false，确保函数对缺失值返回「生成新的」。
 */

import * as crypto from 'crypto'

const TOKEN_BYTES = 32 // 256 位随机，明文为 64 位 hex
const SALT_BYTES = 16
const SCRYPT_KEYLEN = 64
const HASH_PREFIX = 'scrypt'

/** 生成一个新的 Gateway Token 明文（64 位 hex）。 */
export function generateGatewayToken(): string {
  return crypto.randomBytes(TOKEN_BYTES).toString('hex')
}

/** 把 Token 明文哈希成落盘格式：`scrypt$<saltHex>$<hashHex>`。 */
export function hashGatewayToken(token: string): string {
  const salt = crypto.randomBytes(SALT_BYTES)
  const derived = crypto.scryptSync(token, salt, SCRYPT_KEYLEN)
  return `${HASH_PREFIX}$${salt.toString('hex')}$${derived.toString('hex')}`
}

/** 判断落盘值是否是本模块产出的合法哈希串（配置损坏 / 被改时返回 false）。 */
export function isGatewayTokenHash(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const parts = value.split('$')
  if (parts.length !== 3 || parts[0] !== HASH_PREFIX) return false
  const [, saltHex, hashHex] = parts
  return /^[0-9a-f]+$/.test(saltHex) && /^[0-9a-f]+$/.test(hashHex) && hashHex.length === SCRYPT_KEYLEN * 2
}

/**
 * 用落盘哈希校验候选 Token 明文（同步版本，供单测或非热路径使用）。
 * 哈希缺失 / 损坏 / 候选为空一律返回 false，绝不放行。
 */
export function verifyGatewayToken(candidate: string, storedHash: unknown): boolean {
  if (!candidate || !isGatewayTokenHash(storedHash)) return false
  const [, saltHex, hashHex] = storedHash.split('$')
  const expected = Buffer.from(hashHex, 'hex')
  const derived = crypto.scryptSync(candidate, Buffer.from(saltHex, 'hex'), SCRYPT_KEYLEN)
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected)
}

/**
 * 用落盘哈希异步校验候选 Token 明文（走 libuv 线程池，不阻塞 Electron 主线程）。
 * 哈希缺失 / 损坏 / 候选为空一律返回 false，绝不放行。
 */
export async function verifyGatewayTokenAsync(candidate: string, storedHash: unknown): Promise<boolean> {
  if (!candidate || !isGatewayTokenHash(storedHash)) return false
  const [, saltHex, hashHex] = storedHash.split('$')
  const expected = Buffer.from(hashHex, 'hex')
  return new Promise((resolve) => {
    crypto.scrypt(candidate, Buffer.from(saltHex, 'hex'), SCRYPT_KEYLEN, (err, derived) => {
      if (err || !derived || derived.length !== expected.length) {
        resolve(false)
        return
      }
      resolve(crypto.timingSafeEqual(derived, expected))
    })
  })
}

export interface EnsuredGatewayToken {
  /** 落盘用的哈希（调用方负责写入配置存储） */
  hash: string
  /** 本次新生成的 Token 明文；复用既有哈希时为 null（明文不可恢复） */
  generatedToken: string | null
}

/**
 * 确保有一个可用的 Token 校验基准：
 * - 落盘哈希合法 → 复用，`generatedToken` 为 null；
 * - 缺失 / 损坏 → 生成新 Token 并给出其哈希，绝不返回「无校验」状态。
 */
export function ensureGatewayToken(storedHash: unknown): EnsuredGatewayToken {
  if (isGatewayTokenHash(storedHash)) {
    return { hash: storedHash, generatedToken: null }
  }
  const token = generateGatewayToken()
  return { hash: hashGatewayToken(token), generatedToken: token }
}
