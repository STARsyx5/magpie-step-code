// token-stat 的测试：增量读、跨周期重置、token 数格式化
// 跑法：bun test/token-stat.mjs
import { mkdtempSync, writeFileSync, appendFileSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { periodStart, tokensSince, tokens } from "../token-stat.mjs"

let cases = 0
let fails = 0
const ok = (name, cond, extra) => {
  cases++
  if (!cond) fails++
  console.log(`${cond ? "✓" : "✗"} ${name}${cond ? "" : "  ← " + JSON.stringify(extra)}`)
}

const DAY = 86400_000
const since = Date.now() - 5 * DAY

// ---- 1. 基本读数 ---------------------------------------------------------
{
  const dir = mkdtempSync(join(tmpdir(), "sfts-"))
  const ledger = join(dir, "usage.jsonl")
  writeFileSync(
    ledger,
    [
      { t: new Date(since + DAY).toISOString(), provider: "stepfun-cn", in: 100, out: 50, cache_read: 1000 },
      { t: new Date(since + DAY).toISOString(), provider: "stepfun-plan", in: 200, out: 20, cache_read: 0 },
      // 别的 provider，不算
      { t: new Date(since + DAY).toISOString(), provider: "codex", in: 999999, out: 0, cache_read: 0 },
      // 周期之前的，不算
      { t: new Date(since - DAY).toISOString(), provider: "stepfun-cn", in: 55555, out: 0, cache_read: 0 },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n",
  )
  const r = tokensSince(dir, since)
  ok("token 合计只算本供应商本周期", r.tokens === 100 + 50 + 1000 + 200 + 20, r)
  ok("请求数正确", r.requests === 2, r)
  rmSync(dir, { recursive: true, force: true })
}

// ---- 2. 增量读：第二次只算新增的行 ----------------------------------------
{
  const dir = mkdtempSync(join(tmpdir(), "sfts-"))
  const ledger = join(dir, "usage.jsonl")
  writeFileSync(ledger, JSON.stringify({ t: new Date(since + DAY).toISOString(), provider: "stepfun-cn", in: 10, out: 0, cache_read: 0 }) + "\n")
  const a = tokensSince(dir, since)
  ok("第一次读到 10", a.tokens === 10, a)
  appendFileSync(ledger, JSON.stringify({ t: new Date(since + DAY).toISOString(), provider: "stepfun-cn", in: 5, out: 0, cache_read: 0 }) + "\n")
  const b = tokensSince(dir, since)
  ok("第二次累计到 15", b.tokens === 15, b)
  const c = tokensSince(dir, since)
  ok("第三次没有新行就不变", c.tokens === 15, c)
  rmSync(dir, { recursive: true, force: true })
}

// ---- 3. 最后一行没写完时不吞掉 --------------------------------------------
{
  const dir = mkdtempSync(join(tmpdir(), "sfts-"))
  const ledger = join(dir, "usage.jsonl")
  const line = JSON.stringify({ t: new Date(since + DAY).toISOString(), provider: "stepfun-cn", in: 7, out: 0, cache_read: 0 })
  // 故意少写几个字节，模拟半行
  writeFileSync(ledger, line.slice(0, line.length - 8))
  const a = tokensSince(dir, since)
  ok("半行不计（等下次写完再算）", a.tokens === 0, a)
  appendFileSync(ledger, line.slice(line.length - 8) + "\n")
  const b = tokensSince(dir, since)
  ok("写完后补上", b.tokens === 7, b)
  rmSync(dir, { recursive: true, force: true })
}

// ---- 4. 换周期：重置重来 ---------------------------------------------------
{
  const dir = mkdtempSync(join(tmpdir(), "sfts-"))
  const ledger = join(dir, "usage.jsonl")
  writeFileSync(
    ledger,
    JSON.stringify({ t: new Date(since + DAY).toISOString(), provider: "stepfun-cn", in: 100, out: 0, cache_read: 0 }) + "\n",
  )
  const a = tokensSince(dir, since)
  ok("旧周期读到 100", a.tokens === 100, a)
  // 换周期：起点变了，之前的记录不算
  const b = tokensSince(dir, since + 10 * DAY)
  ok("新周期重新统计", b.tokens === 0, b)
  rmSync(dir, { recursive: true, force: true })
}

// ---- 5. 账本被截断（变小）时重置 -------------------------------------------
{
  const dir = mkdtempSync(join(tmpdir(), "sfts-"))
  const ledger = join(dir, "usage.jsonl")
  writeFileSync(
    ledger,
    Array.from({ length: 50 }, (_, i) =>
      JSON.stringify({ t: new Date(since + DAY).toISOString(), provider: "stepfun-cn", in: 10, out: 0, cache_read: 0 }),
    ).join("\n") + "\n",
  )
  const a = tokensSince(dir, since)
  ok("先读到 500", a.tokens === 500, a)
  writeFileSync(
    ledger,
    JSON.stringify({ t: new Date(since + DAY).toISOString(), provider: "stepfun-cn", in: 3, out: 0, cache_read: 0 }) + "\n",
  )
  const b = tokensSince(dir, since)
  ok("账本变小则重置重来", b.tokens === 3, b)
  rmSync(dir, { recursive: true, force: true })
}

// ---- 6. 没有账本文件 -------------------------------------------------------
{
  const dir = mkdtempSync(join(tmpdir(), "sfts-"))
  const r = tokensSince(dir, since)
  ok("没有账本返回 0", r.tokens === 0 && r.requests === 0, r)
  rmSync(dir, { recursive: true, force: true })
}

// ---- 7. 周期起点 -----------------------------------------------------------
{
  const reset = Date.now() + 25 * DAY
  const start = periodStart(reset)
  ok("周期起点是重置时刻往前一个月", Math.abs(reset - start - 30 * DAY) < 1000, { reset, start })
  ok("没有重置时刻也能给出起点", periodStart(0) > 0)
}

// ---- 8. token 数的显示格式 --------------------------------------------------
for (const [n, want] of [
  [18000000000, "18B"],
  [123600000, "124M"],
  [456300000, "456M"],
  [5670123, "5.67M"],
  [1500, "1.5K"],
  [500, "500"],
  [0, "0"],
]) {
  ok(`tokens(${n}) = ${want}`, tokens(n) === want, tokens(n))
}

console.log(`\n${cases - fails}/${cases} 通过${fails ? `，${fails} 个失败` : ""}`)
process.exit(fails ? 1 : 0)
