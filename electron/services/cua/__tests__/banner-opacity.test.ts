import { describe, it, expect } from 'vitest'
import {
  normalizeCuaBannerOpacity,
  DEFAULT_CUA_BANNER_OPACITY,
  MIN_CUA_BANNER_OPACITY,
  MAX_CUA_BANNER_OPACITY,
} from '../index'

describe('normalizeCuaBannerOpacity', () => {
  it('returns default for non-finite values', () => {
    expect(normalizeCuaBannerOpacity(undefined)).toBe(DEFAULT_CUA_BANNER_OPACITY)
    expect(normalizeCuaBannerOpacity(null)).toBe(DEFAULT_CUA_BANNER_OPACITY)
    expect(normalizeCuaBannerOpacity(NaN)).toBe(DEFAULT_CUA_BANNER_OPACITY)
    expect(normalizeCuaBannerOpacity('90')).toBe(DEFAULT_CUA_BANNER_OPACITY)
  })

  it('clamps to 20–100 and rounds', () => {
    expect(normalizeCuaBannerOpacity(10)).toBe(MIN_CUA_BANNER_OPACITY)
    expect(normalizeCuaBannerOpacity(150)).toBe(MAX_CUA_BANNER_OPACITY)
    expect(normalizeCuaBannerOpacity(87.4)).toBe(87)
    expect(normalizeCuaBannerOpacity(90)).toBe(90)
  })
})