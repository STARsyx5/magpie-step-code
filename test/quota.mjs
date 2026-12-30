import assert from "node:assert/strict"
import { grantRing, ring, quotaCard } from "../quota.mjs"

const now = Date.UTC(2030, 0, 1)
const soon = now / 1000 + 60
const grant = { usableNow: true, creditTotal: "3000000", creditResidual: "1250000", expireAt: soon }
const grants = [
  { ...grant, expireAt: 0 },
  { ...grant, expireAt: now / 1000 },
  { ...grant, usableNow: false },
  grant,
  { ...grant, creditResidual: "120000" },
]
const gift = grantRing(grants, now)
assert.equal(gift.limit, 9)
assert.equal(gift.amount, 6.38)
assert.equal(gift.display, "剩余 ¥2.62 / ¥9.00")
assert.equal(gift.runsOut, 1.37)
assert.equal(gift.runsOutAt, new Date(soon * 1000).toISOString())
assert.equal(grantRing([], now).limit, 0)

const subscription = ring("套餐", 100000000, 12344999)
assert.equal(subscription.limit, 100)
assert.equal(subscription.display, "剩余 ¥12.34 / ¥100.00")
assert.equal(subscription.used, 87.655001)
assert.equal(ring("套餐", 1000000, 1000000).display, "剩余 ¥1.00 / ¥1.00")
const plan = { windows: [subscription, grantRing([grant], now)] }
const card = quotaCard(plan, { gift })
assert.deepEqual(card.windows.map(w => w.name), ["套餐", "赠额", "DeepSeek"])
assert.equal(card.windows[1].limit, 9)
assert.equal(card.windows.every(w => w.unit === "元" && !w.text), true)
assert.equal(card.balance, undefined)
assert.equal(card.windows[0].aside, true)
assert.equal(card.windows[1].aside, false)
assert.equal(quotaCard(plan, { gift: grantRing([]) }).windows[0].aside, undefined)
assert.equal(quotaCard({ ...plan, exhausted: true, error: "套餐额度已用完" }, { gift }).error, undefined)
assert.equal(quotaCard({ ...plan, error: "请检查套餐登录" }, { gift }).error, "请检查套餐登录")
assert.equal(quotaCard({}, { subscription, gift }).windows.length, 3)
assert.equal(quotaCard({ windows: [subscription] }, { error: "查询失败" }).error, "查询失败")
assert.equal(quotaCard({}, { gift: grantRing([]) }).windows[0].used, 100)
assert.equal(card.windows[2].display, "预估剩余 ¥12.62 / ¥19.00")
assert.equal(card.windows[2].aside, true)
assert.deepEqual(quotaCard(plan, { gift }, false).windows, card.windows.slice(0, 2))
assert.deepEqual(quotaCard({ windows: [] }).windows, [])
assert.equal(quotaCard({}, { gift }).windows[1].display, gift.display)

function deepSeek(paid, poolLeft, bonus = gift) {
  const desktop = {
    subscription: ring("套餐", 100_000_000, paid * 1_000_000),
    gift: bonus, deepSeekPool: { remaining: String(poolLeft * 1_000_000) },
  }
  return quotaCard({}, desktop).windows[2]
}

assert.equal(deepSeek(95, 15).display, "剩余 ¥12.62 / ¥19.00")
assert.equal(deepSeek(10, 10).amount, 6.38)
assert.equal(deepSeek(4, 9).display, "剩余 ¥6.62 / ¥19.00")
assert.equal(deepSeek(4, 2).display, "剩余 ¥4.62 / ¥19.00")
assert.equal(deepSeek(0, 8).display, "剩余 ¥2.62 / ¥19.00")
assert.equal(deepSeek(99, 0).display, "剩余 ¥2.62 / ¥19.00")
assert.equal(deepSeek(40, 5, grantRing([], now)).display, "剩余 ¥5.00 / ¥10.00")
assert.equal(deepSeek(40, 0, grantRing([], now)).used, 100)
const afterSpending = grantRing([...grants.slice(0, -1), { ...grant, creditResidual: "20000" }], now)
assert.equal(deepSeek(4, 9, afterSpending).display, "剩余 ¥6.52 / ¥19.00")
assert.equal(deepSeek(4, 9, grantRing(grants, now + 60_000)).display, "剩余 ¥5.25 / ¥13.00")
console.log("套餐、赠额、DeepSeek 上限与共享余额、开关和金额换算验证通过")
