import { describe, expect, it } from 'vitest'
import {
  NEW_TURN_ANCHOR_RATIO,
  turnAnchorScrollOffset,
  turnMinHeightForAnchor,
} from './message-turn-anchor'

/** 贴底滚动后，提问上沿相对视口顶端的位置。滚动到不了时夹在 0。 */
function pinnedVisualTop(
  itemOffset: number,
  clientHeight: number,
  paddingTop: number,
  paddingBottom: number,
): number {
  const minHeight = turnMinHeightForAnchor(itemOffset, clientHeight, paddingBottom)
  const scrollHeight = paddingTop + minHeight + paddingBottom
  const scrollTop = Math.max(0, scrollHeight - clientHeight)
  return paddingTop + itemOffset - scrollTop
}

describe('新一轮提问落在靠上的黄金分割', () => {
  const clientHeight = 800
  const paddingTop = 12
  const paddingBottom = 12

  it('锚点在视口上方约 0.382，下面留出约 0.618', () => {
    expect(NEW_TURN_ANCHOR_RATIO).toBe(0.382)
    expect(1 - NEW_TURN_ANCHOR_RATIO).toBeCloseTo(0.618, 5)
  })

  it('前面有足够历史时，贴底后提问上沿在这条线上，并和滚动锚点重合', () => {
    const itemOffset = 2000
    const top = pinnedVisualTop(itemOffset, clientHeight, paddingTop, paddingBottom)
    expect(top).toBeCloseTo(clientHeight * NEW_TURN_ANCHOR_RATIO, 5)

    const minHeight = turnMinHeightForAnchor(itemOffset, clientHeight, paddingBottom)
    const scrollHeight = paddingTop + minHeight + paddingBottom
    const pinnedScroll = scrollHeight - clientHeight
    const anchoredScroll = itemOffset + turnAnchorScrollOffset(paddingTop, clientHeight)
    expect(anchoredScroll).toBe(pinnedScroll)
  })

  it('前面不够到这条线时停在实际能到的最高处，不把滚动拉成负数', () => {
    expect(pinnedVisualTop(0, clientHeight, paddingTop, paddingBottom)).toBe(paddingTop)
    expect(pinnedVisualTop(28, clientHeight, paddingTop, paddingBottom)).toBe(paddingTop + 28)
    expect(turnAnchorScrollOffset(paddingTop, clientHeight)).toBeLessThan(0)
    expect(turnMinHeightForAnchor(0, 10, 12)).toBe(0)
  })
})
