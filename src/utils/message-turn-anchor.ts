/**
 * 新一轮提问的上沿落在视口靠上的黄金分割处。
 * 从顶端约 0.382，下面留出约 0.618 的篇幅给回答。
 */
export const NEW_TURN_ANCHOR_RATIO = 0.382

export function newTurnAnchorTop(clientHeight: number, ratio = NEW_TURN_ANCHOR_RATIO): number {
  return clientHeight * ratio
}

/**
 * 列表最小高度。贴着滚动底部时，这条提问的上沿正好在视口锚点上。
 * 前面的内容不够放到这条线时，滚动会被夹在顶端，提问停在实际能到的最高处，不再为了凑位置在上面补空白。
 */
export function turnMinHeightForAnchor(
  itemOffset: number,
  clientHeight: number,
  paddingBottom: number,
  ratio = NEW_TURN_ANCHOR_RATIO,
): number {
  return Math.max(0, itemOffset + clientHeight - newTurnAnchorTop(clientHeight, ratio) - paddingBottom)
}

/**
 * 相对 `itemOffset` 的纵向滚动偏移（`scrollTop = itemOffset + offset`）。
 * 正值把条目往上推出视口，负值把它往下留在视口里。
 */
export function turnAnchorScrollOffset(
  paddingTop: number,
  clientHeight: number,
  ratio = NEW_TURN_ANCHOR_RATIO,
): number {
  return paddingTop - newTurnAnchorTop(clientHeight, ratio)
}
