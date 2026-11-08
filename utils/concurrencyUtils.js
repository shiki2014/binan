/**
 * 并发控制工具
 * 用于批量请求外部接口时限制在途数量，避免瞬间打满交易所权重限制。
 */

/**
 * 以固定并发度依次处理列表，结果顺序与输入一致。
 * worker 抛出的异常会终止整体（调用方应自行在 worker 内捕获可忽略的错误）。
 *
 * @param {Array} items 待处理列表
 * @param {number} limit 最大并发数
 * @param {(item: any, index: number) => Promise<any>} worker 处理函数
 * @param {{ shouldStop?: () => boolean }} [options] 可选的提前终止条件（用于时间预算）
 * @returns {Promise<Array>} 与输入等长的结果数组（未处理的位置为 undefined）
 */
async function mapWithConcurrency(items, limit, worker, options = {}) {
  const list = Array.isArray(items) ? items : []
  if (typeof worker !== 'function') {
    throw new Error('mapWithConcurrency 需要传入处理函数')
  }
  if (!list.length) return []

  const maxConcurrency = Math.max(1, Math.min(Math.floor(Number(limit) || 1), list.length))
  const results = new Array(list.length)
  let cursor = 0

  async function runner() {
    while (true) {
      if (typeof options.shouldStop === 'function' && options.shouldStop()) return
      const index = cursor
      cursor += 1
      if (index >= list.length) return
      results[index] = await worker(list[index], index)
    }
  }

  await Promise.all(Array.from({ length: maxConcurrency }, () => runner()))
  return results
}

module.exports = {
  mapWithConcurrency
}
