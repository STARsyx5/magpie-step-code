const perYuan = 1_000_000
export const currency = new Intl.NumberFormat("zh-CN", {
  style: "currency", currency: "CNY", currencyDisplay: "narrowSymbol",
  minimumFractionDigits: 2, maximumFractionDigits: 2,
})

export function ring(name, total, remaining, percent) {
  const left = Math.min(total, Math.max(0, remaining))
  const spent = total - left
  const used = percent ?? (total > 0 ? 100 * spent / total : 100)
  return {
    name,
    used: Math.min(100, Math.max(0, used)),
    amount: spent / perYuan,
    limit: total / perYuan,
    unit: "元",
    display: `剩余 ${currency.format(left / perYuan)} / ${currency.format(total / perYuan)}`,
  }
}

export function grantRing(grants, now = Date.now()) {
  let total = 0
  let remaining = 0
  const batches = new Map()
  for (const grant of grants) {
    if (!grant.usableNow) continue
    const expires = Number(grant.expireAt) > 0 ? Number(grant.expireAt) * 1000 : Infinity
    if (expires <= now) continue
    const limit = Number(grant.creditTotal)
    const left = Math.max(0, Math.min(limit, Number(grant.creditResidual ?? 0)))
    if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(left)) continue
    total += limit
    remaining += left
    if (left > 0 && Number.isFinite(expires) && expires <= 8.64e15) {
      batches.set(expires, (batches.get(expires) ?? 0) + left)
    }
  }
  const gift = ring("赠额", total, remaining)
  gift.aside = true
  gift.expirations = Array.from(batches, ([at, value]) => ({ at, amount: value / perYuan }))
    .sort((a, b) => a.at - b.at)
  if (gift.expirations.length) {
    gift.runsOutAt = new Date(gift.expirations[0].at).toISOString()
    gift.runsOut = gift.expirations[0].amount
  }
  return gift
}

// 先还原为整数积分，再计算共享余额，避免用界面上四舍五入后的金额计算。
function deepSeekRing(subscription, gift, pool) {
  const paidTotal = Math.round((subscription?.limit ?? 0) * perYuan)
  const paidLeft = paidTotal - Math.round((subscription?.amount ?? 0) * perYuan)
  const giftTotal = Math.round((gift?.limit ?? 0) * perYuan)
  const giftLeft = giftTotal - Math.round((gift?.amount ?? 0) * perYuan)
  const cap = Math.floor(paidTotal / 10)
  const remaining = pool?.remaining == null ? NaN : Number(pool.remaining)
  const known = Number.isFinite(remaining) && remaining >= 0
  const usable = Math.min(paidLeft, cap, known ? remaining : cap)
  const window = ring("DeepSeek", giftTotal + cap, giftLeft + usable)
  if (!known && usable > 0) window.display = "预估" + window.display
  // 合并环仅用于展示，避免同一份额度参与两次路由判断。
  window.aside = true
  return window
}

// 同一批活动可能同时出现在两个接口中，以桌面端的逐笔记录为准。
export function quotaCard(plan, desktop, showDeepSeek = true) {
  const subscription = plan?.windows?.find(w => w.name === "套餐") ?? desktop?.subscription
  const gift = desktop?.gift ?? plan?.windows?.find(w => w.name === "赠额")
  const windows = [subscription, gift].filter(Boolean).map(window => ({ ...window }))
  for (const window of windows) delete window.expirations
  const card = { ...plan, windows }
  // 路由依据当前可用的环，另一项用尽时不能阻止整张卡继续使用。
  if (gift && gift.limit > gift.amount) {
    if (subscription) windows[0].aside = true
    windows.at(-1).aside = false
    if (plan?.exhausted) delete card.error
  }
  if (showDeepSeek && (subscription || gift)) {
    windows.push(deepSeekRing(subscription, gift, desktop?.deepSeekPool ?? plan?.deepSeekPool))
  }
  delete card.deepSeekPool
  delete card.exhausted
  if (!gift && desktop?.error) card.error = desktop.error
  return card
}
