/**
 * token-stat.mjs —— 从 magpie 的用量账本里统计 Step Plan 的 token 消耗
 *
 * 为什么需要它：平台的套餐用量接口只给 Credit，不给 token。
 * 要回答「还剩多少钱 ≈ 还能用多少 token」，得把两边对上：
 *
 *   平台给：剩余 credits（credit_buckets[].remaining）
 *   本机有：每个请求的 in / out / cache_read（magpie 的 usage.jsonl）
 *
 * 于是：token/credit = 本周期 token ÷ 本周期已用 credits
 *       预计可用 token = 剩余 credits × token/credit
 *
 * 这个比值是「按当前用量结构」的经验值——缓存命中占比一变，它就变。
 * 所以卡片上写的是估算，不是平台的官方数字。
 *
 * 账本以追加方式记录用量，每次刷新都全读太慢，所以增量读：
 * 记下上次的字节偏移，下次只读新增的行。跨额度周期时偏移归零重扫。
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, openSync, readSync, closeSync } from "node:fs"
import { join } from "node:path"

// Step Plan 的额度按月发放、到期清零，所以一个周期就是一个月
const PERIOD_MS = 30 * 24 * 3600 * 1000

// 只算这几个供应商的请求（切换供应商前后的记录都要算进去）
const PROVIDERS = new Set(["stepfun-cn", "stepfun-plan"])

const readJSON = (p, fallback) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"))
  } catch {
    return fallback
  }
}

/**
 * 周期起点：下次重置时刻往前推一个月。
 * 季付/年付也是按月发额度，所以这个推法对三种付费方式都成立。
 */
export const periodStart = (resetsAtMs) =>
  resetsAtMs ? resetsAtMs - PERIOD_MS : Date.now() - PERIOD_MS

/**
 * 增量读账本，返回本周期内本供应商的 token 总量。
 * @param {string} directory magpie 的配置目录
 * @param {number} since 周期起点（毫秒）
 */
export function tokensSince(directory, since) {
  const ledger = join(directory, "usage.jsonl")
  if (!existsSync(ledger)) return { tokens: 0, requests: 0 }

  const stateDir = join(directory, "plugin-work")
  const statePath = join(stateDir, "stepfun-plan-tokens.json")
  const size = statSync(ledger).size

  let state = readJSON(statePath, null)
  // 账本被截断（重置）或周期换了，都要从头来
  if (!state || state.period !== since || state.offset > size) {
    state = { period: since, offset: 0, tokens: 0, requests: 0 }
  }
  if (state.offset === size) {
    save(stateDir, statePath, state)
    return { tokens: state.tokens, requests: state.requests }
  }

  const len = size - state.offset
  const buf = Buffer.allocUnsafe(len)
  const fd = openSync(ledger, "r")
  try {
    readSync(fd, buf, 0, len, state.offset)
  } finally {
    closeSync(fd)
  }

  // 最后一行可能还没写完，只处理到最后一个换行
  const text = buf.toString("utf8")
  const cut = text.lastIndexOf("\n")
  const chunk = cut >= 0 ? text.slice(0, cut + 1) : ""
  state.offset += Buffer.byteLength(chunk, "utf8")

  for (const line of chunk.split("\n")) {
    if (!line) continue
    let r
    try {
      r = JSON.parse(line)
    } catch {
      continue
    }
    if (!PROVIDERS.has(r?.provider)) continue
    const t = Date.parse(r?.t ?? "")
    if (!Number.isFinite(t) || t < since) continue
    const inTok = num(r.in)
    const outTok = num(r.out)
    const cache = num(r.cache_read)
    state.tokens += inTok + outTok + cache
    state.requests += 1
  }

  save(stateDir, statePath, state)
  return { tokens: state.tokens, requests: state.requests }
}

function save(dir, path, state) {
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(path, JSON.stringify(state))
  } catch {
    // 存不进去就只是下次多读一遍，不影响功能
  }
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0)

// token 数压成 16.3B / 4.21M / 862K
export function tokens(n) {
  if (!Number.isFinite(n) || n <= 0) return "0"
  const one = (x) => {
    const s = x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2)
    return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s
  }
  if (n >= 1e9) return `${one(n / 1e9)}B`
  if (n >= 1e6) return `${one(n / 1e6)}M`
  if (n >= 1e3) return `${one(n / 1e3)}K`
  return String(Math.round(n))
}
