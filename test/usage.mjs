// 用 mock 数据验证插件的 usage 解析：文档示例、多桶、缺字段、各种失败路径。
// 跑法：bun test/usage.mjs（在插件目录的上一级）
import { StepFunPlanPlugin, _internal } from "../index.mjs"

const { DEFAULT_MODELS, credits } = _internal
const plugin = await StepFunPlanPlugin({})
const getAuth = async () => ({ type: "api", key: "k" })

let cases = 0
let fails = 0
const ok = (name, cond, extra) => {
  cases++
  if (!cond) fails++
  console.log(`${cond ? "✓" : "✗"} ${name}${cond ? "" : "  ← " + JSON.stringify(extra)}`)
}

// 直接换掉全局 fetch，比包一层的写法可靠
function mock(map) {
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    const hit = map.find(([k]) => u.includes(k))
    if (!hit) throw new Error(`mock 没料到这个请求：${u}`)
    const [_, status, body] = hit
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
  }
  return () => {
    globalThis.fetch = real
  }
}

// 未来的时间戳：30 天后
const DAY = 86400_000
const soon = Date.now() + 30 * DAY
const doc = () => ({
  schema_version: 1,
  observed_at_ms: Date.now(),
  scope: "personal_account",
  account: { id: "example-account" },
  plan: {
    state: "known",
    family: "token",
    name: "Token-Plus-月付-官方原价",
    subscription: { id: "example-plan", expires_at_ms: soon },
  },
  quota: {
    state: "known",
    allowed: true,
    reason: null,
    windows: [],
    credit_buckets: [
      {
        type: "subscription",
        total: "1600000000",
        remaining: "983000000",
        used_percent: 38.5625,
        resets_at_ms: null,
        expires_at_ms: soon,
      },
    ],
  },
})

// ---- 1. 平台文档里的原始示例（时间挪到 30 天后）---------------------------
let restore = mock([
  ["/usage", 200, doc()],
  ["/v1/accounts", 200, { availableBalance: 20 }],
])
let r = await plugin.auth.usage(getAuth)
restore()
console.log("\n[1] 文档示例 →", JSON.stringify(r, null, 1))
ok("套餐名", r.plan === "Token-Plus-月付-官方原价", r.plan)
ok("到期时间", r.until === new Date(soon).toISOString(), r.until)
ok("没给显示名就不显示账号名（不摆内部 id）", r.user === undefined, r.user)
ok("额度窗口 + 现金窗口", r.windows.length === 2 && r.windows[0].name === "月度", r.windows)
ok("窗口名=月度（短标签）", r.windows[0]?.name === "月度", r.windows[0])
ok("百分比取官方 used_percent", r.windows[0]?.used === 38.5625, r.windows[0]?.used)
ok("已用量", r.windows[0]?.amount === 617000000, r.windows[0]?.amount)
ok("总量", r.windows[0]?.limit === 1600000000, r.windows[0]?.limit)
ok("单位 credits", r.windows[0]?.unit === "credits", r.windows[0]?.unit)
ok("重置时间退化到到期", r.windows[0]?.resetsAt === new Date(soon).toISOString(), r.windows[0]?.resetsAt)
ok("计数显示", r.windows[0]?.display === "617M / 1.6B credits", r.windows[0]?.display)
ok("窗口跨度>0", r.windows[0]?.span > 0, r.windows[0]?.span)
ok("现金余额", r.balance === "¥20.00", r.balance)

// ---- 2. 多个额度桶（订阅 + 加油包）--------------------------------------
const multi = doc()
multi.quota.credit_buckets.push({ type: "booster", total: "200000000", remaining: "50000000", used_percent: 75, expires_at_ms: soon })
restore = mock([["/usage", 200, multi]])
r = await plugin.auth.usage(getAuth)
restore()
console.log("\n[2] 两个桶 →", JSON.stringify(r.windows, null, 1))
ok("两个窗口（额度 + 加油包 + 现金）", r.windows.length === 3, r.windows.length)
ok("第二个叫加油包", r.windows[1]?.name === "加油包", r.windows[1])
ok("加油包百分比", r.windows[1]?.used === 75, r.windows[1]?.used)
ok("加油包计数", r.windows[1]?.display === "150M / 200M credits", r.windows[1]?.display)

// ---- 3. 没给 used_percent，按 remaining 反算 -----------------------------
const noPct = doc()
noPct.quota.credit_buckets = [{ type: "subscription", total: "1000", remaining: "250", expires_at_ms: soon }]
restore = mock([["/usage", 200, noPct]])
r = await plugin.auth.usage(getAuth)
restore()
ok("\n[3] 缺 used_percent 时按剩余算 75%", r.windows[0]?.used === 75, r.windows[0]?.used)

// ---- 4. 认不出的桶类型用原值，不出空名字 ---------------------------------
const weird = doc()
weird.quota.credit_buckets = [{ type: "spring_sale", total: "10", remaining: "4", expires_at_ms: soon }]
restore = mock([["/usage", 200, weird]])
r = await plugin.auth.usage(getAuth)
restore()
ok("[4] 陌生类型显示原值", r.windows[0]?.name === "spring_sale", r.windows[0])

// ---- 5. 401 → 抛 signIn: expired，让 magpie 标记重新登录 -----------------
restore = mock([["/usage", 401, { error: "Incorrect API key provided" }]])
let threw
r = await plugin.auth.usage(getAuth).catch((e) => {
  threw = e
  return null
})
restore()
ok("[5] 401 抛带 signIn 的错误", threw?.signIn === "expired", threw?.signIn)

// ---- 6. 500 → 只报错，不崩溃 ----------------------------------------------
restore = mock([["/usage", 500, { error: "boom" }]])
r = await plugin.auth.usage(getAuth)
restore()
ok("[6] HTTP 500 时给 error 和空窗口", typeof r.error === "string" && Array.isArray(r.windows) && r.windows.length === 0, r)

// ---- 7. 网络断开 → 只报错 -------------------------------------------------
restore = mock([])
r = await plugin.auth.usage(getAuth).catch(() => "抛出来了")
restore()
ok("[7] 网络异常时不往外抛", typeof r === "object" && typeof r.error === "string", r)

// ---- 8. 额度用尽：显示平台给的原因 ---------------------------------------
const empty = doc()
empty.quota = { ...empty.quota, allowed: false, reason: "quota exhausted", credit_buckets: [] }
restore = mock([["/usage", 200, empty]])
r = await plugin.auth.usage(getAuth)
restore()
ok("[8] 用尽时显示原因", r.error === "quota exhausted", r.error)

// ---- 9. 现金接口挂了不影响额度环 -----------------------------------------
restore = mock([
  ["/usage", 200, doc()],
  ["/v1/accounts", 503, {}],
])
r = await plugin.auth.usage(getAuth)
restore()
ok("[9] 现金接口 503 时没有 balance 但窗口还在", r.balance === undefined && r.windows.length === 2 && r.windows[1].display.includes("读不到"), r)

// ---- 10. 秒级时间戳也要认 ------------------------------------------------
// 秒级时间戳本身没有毫秒，所以期望值取整到秒再比
const secs = doc()
const soonSecs = Math.floor(soon / 1000) * 1000
secs.plan.subscription.expires_at_ms = soonSecs / 1000
secs.quota.credit_buckets[0].expires_at_ms = soonSecs / 1000
restore = mock([["/usage", 200, secs]])
r = await plugin.auth.usage(getAuth)
restore()
ok("[10] 秒级时间戳换算成毫秒", r.until === new Date(soonSecs).toISOString(), r.until)

// ---- 11. 没登录时安静返回 ------------------------------------------------
r = await plugin.auth.usage(async () => ({ type: "api" }))
ok("[11] 没 key 时返回空窗口", Array.isArray(r.windows) && r.windows.length === 0, r)

// ---- 12. 模型列表：上游拉得到就用上游的，保留默认 limit -------------------
restore = mock([["/models", 200, { data: [{ id: "step-5-preview" }, { id: "step-9-future" }] }]])
const models = await plugin.provider.models({ models: DEFAULT_MODELS }, { auth: { type: "api", key: "k" } })
restore()
console.log("\n[12] 上游模型 →", Object.keys(models))
ok("保留默认 limit", models["step-5-preview"]?.limit?.context === 1024000, models["step-5-preview"])
ok("新模型也收", "step-9-future" in models, Object.keys(models))

// ---- 13. 上游挂了保留默认列表 --------------------------------------------
restore = mock([["/models", 500, {}]])
const fallback = await plugin.provider.models({ models: DEFAULT_MODELS }, { auth: { type: "api", key: "k" } })
restore()
ok("[13] 上游 500 时保留默认列表", Object.keys(fallback).length === Object.keys(DEFAULT_MODELS).length, Object.keys(fallback))

// ---- 14. credits() 的单位换算（那个吃掉末尾零的 bug）---------------------
console.log("\n[14] credits() 换算")
for (const [n, want] of [
  [617000000, "617M"],
  [1600000000, "1.6B"],
  [150000000, "150M"],
  [200000000, "200M"],
  [1000000000, "1B"],
  [2000000000, "2B"],
  [1000, "1K"],
  [1500, "1.5K"],
  [500, "500"],
  [0, "0"],
  [999, "999"],
  [12345, "12.3K"],
]) {
  ok(`credits(${n}) = ${want}`, credits(n) === want, credits(n))
}

// ---- 15. 模拟季付订阅，区分月度重置与订阅到期 -----------------------------
const quarterly = doc()
const expires = soon + 60 * DAY
quarterly.plan.name = "示例季付"
quarterly.plan.subscription.expires_at_ms = expires
quarterly.quota.credit_buckets = [{
  type: "subscription",
  total: "2000000000",
  remaining: "1997530865",
  used_percent: 0.12345675,
  resets_at_ms: soon,
  expires_at_ms: expires,
}]
restore = mock([
  ["/usage", 200, quarterly],
  ["/v1/accounts", 200, { object: "account", type: "prepaid", balance: 6.25, total_cash_balance: 0, total_voucher_balance: 6.25 }],
])
r = await plugin.auth.usage(getAuth)
restore()
ok("[15] 套餐名", r.plan === "示例季付", r.plan)
ok("季付到期时间", r.until === new Date(expires).toISOString(), r.until)
ok("没给显示名就不显示账号名", r.user === undefined, r.user)
ok("百分比取平台精度", r.windows[0]?.used === 0.12345675, r.windows[0]?.used)
ok("已用积分", r.windows[0]?.amount === 2469135, r.windows[0]?.amount)
ok("总积分", r.windows[0]?.limit === 2000000000, r.windows[0]?.limit)
ok("计数显示", r.windows[0]?.display === "2.47M / 2B credits", r.windows[0]?.display)
ok("月度重置时间", r.windows[0]?.resetsAt === new Date(soon).toISOString(), r.windows[0]?.resetsAt)
ok("窗口跨度大于零", r.windows[0]?.span > 0, r.windows[0]?.span)
ok("现金余额", r.balance === "¥6.25", r.balance)

// ---- 16. 发出去的认证头必须是裸 token，不能是 Bearer ----------------------
{
  const real = globalThis.fetch
  let seen = null
  globalThis.fetch = async (url, init) => {
    seen = new Headers(init?.headers).get("authorization")
    return new Response(JSON.stringify(doc()), { status: 200 })
  }
  await plugin.auth.usage(getAuth)
  globalThis.fetch = real
  ok("\n[16] usage 发裸 token", seen === "k", seen)
}

{
  const loader = await plugin.auth.loader(getAuth)
  ok("[16b] loader 给了 baseURL", loader.baseURL === _internal.BASE, loader.baseURL)
  const real = globalThis.fetch
  let seen = null
  globalThis.fetch = async (url, init) => {
    seen = new Headers(init?.headers).get("authorization")
    return new Response("{}", { status: 200 })
  }
  // 模拟 AI SDK 按 apiKey 自己加了 Bearer 头，loader 必须盖掉它
  await loader.fetch(`${_internal.BASE}/chat/completions`, {
    method: "POST",
    headers: { authorization: "Bearer k" },
    body: "{}",
  })
  globalThis.fetch = real
  ok("[16c] loader 把 Bearer 盖成裸 token", seen === "k", seen)
}

// ---- 17. 卡片上的账号名：选项 > 登录时存的 > 不显示 -----------------------
{
  const p2 = await StepFunPlanPlugin({}, { displayName: "工作账号" })
  restore = mock([["/usage", 200, doc()]])
  r = await p2.auth.usage(getAuth)
  restore()
  ok("\n[17] 选项里的 displayName 显示在卡片上", r.user === "工作账号", r.user)
}
{
  const p3 = await StepFunPlanPlugin({}, {})
  restore = mock([["/usage", 200, doc()]])
  r = await p3.auth.usage(async () => ({ type: "api", key: "k", metadata: { email: "登录时填的名字" } }))
  restore()
  ok("[17b] 没有选项时用登录时存下的名字", r.user === "登录时填的名字", r.user)
}
{
  const p4 = await StepFunPlanPlugin({}, {})
  restore = mock([["/usage", 200, doc()]])
  r = await p4.auth.usage(async () => ({ type: "api", key: "k" }))
  restore()
  ok("[17c] 都没有时不显示账号名", r.user === undefined, r.user)
}

// ---- 18. 登录时的 authorize：校验 key，顺手存下显示名 --------------------
{
  const p5 = await StepFunPlanPlugin({}, {})
  restore = mock([["/usage", 200, doc()]])
  const res = await p5.auth.methods[0].authorize({ key: "k", displayName: "我的号" })
  restore()
  ok("\n[18] authorize 成功时存下显示名", res.type === "success" && res.key === "k" && res.metadata?.email === "我的号", res)
}
{
  const p6 = await StepFunPlanPlugin({}, {})
  restore = mock([["/usage", 200, doc()]])
  const res = await p6.auth.methods[0].authorize({ key: "k" })
  restore()
  ok("[18b] 没填名字时退回套餐名", res.metadata?.email === "Token-Plus-月付-官方原价", res)
}
{
  const p7 = await StepFunPlanPlugin({}, {})
  restore = mock([["/usage", 401, { error: "Incorrect API key provided" }]])
  const res = await p7.auth.methods[0].authorize({ key: "bad" })
  restore()
  ok("[18c] key 无效时登录当场失败", res.type === "failed" && typeof res.error === "string", res)
}
{
  const p8 = await StepFunPlanPlugin({}, {})
  restore = mock([])
  const res = await p8.auth.methods[0].authorize({ key: "k" })
  restore()
  ok("[18d] 网络不通时登录失败并说人话", res.type === "failed" && res.error.includes("连不上"), res)
}

// ---- 19. 上游给的真实规格要覆盖硬编码的默认值 ----------------------------
// 2026-11-26~12-01 从 GET /step_plan/v1/models 实测拿到的原始响应。
// step-5 是正式版；preview 继续保留，已有会话不会被改名。
const UPSTREAM = {
  data: [
    {
      id: "step-5",
      object: "model",
      created: 1796019030,
      owned_by: "stepai",
      model_type: "大语言模型",
      max_input_tokens: 1024000,
      max_output_tokens: 64000,
      enable_vision_input: true,
      enable_reason: true,
      supported_protocols: ["chat", "messages", "responses"],
      reasoning_effort_support_list: ["low", "medium", "high", "xhigh", "max"],
    },
    {
      id: "step-5-preview",
      object: "model",
      created: 1789564127,
      owned_by: "stepai",
      model_type: "大语言模型",
      max_input_tokens: 1024000,
      max_output_tokens: 64000,
      enable_vision_input: true,
      enable_reason: true,
      supported_protocols: ["chat", "messages", "responses"],
      reasoning_effort_support_list: ["low", "medium", "high"],
    },
    {
      id: "step-3.5-flash",
      object: "model",
      max_input_tokens: 262144,
      enable_vision_input: false,
      enable_reason: true,
      supported_protocols: ["chat", "messages"],
      reasoning_effort_support_list: ["low", "medium", "high"],
    },
    {
      id: "step-router-v1",
      object: "model",
      max_input_tokens: 262144,
      enable_vision_input: false,
      enable_reason: true,
      supported_protocols: ["chat", "messages", "responses"],
    },
    { id: "stepaudio-2.5-chat", object: "model", model_type: "实时语音" },
  ],
}
restore = mock([["/models", 200, UPSTREAM]])
const real = await plugin.provider.models({ models: DEFAULT_MODELS }, { auth: { type: "api", key: "k" } })
restore()
console.log("\n[19] 上游规格映射 →", JSON.stringify(real["step-5"], null, 1))
ok("Step 5 默认表里有正式版", DEFAULT_MODELS["step-5"]?.name === "Step 5", DEFAULT_MODELS["step-5"])
ok("Step 5 默认 1M / 64k", DEFAULT_MODELS["step-5"]?.limit?.context === 1024000 && DEFAULT_MODELS["step-5"]?.limit?.output === 64000, DEFAULT_MODELS["step-5"]?.limit)
ok("Step 5 默认五档推理", Object.keys(DEFAULT_MODELS["step-5"]?.variants ?? {}).join(",") === "low,medium,high,xhigh,max", DEFAULT_MODELS["step-5"]?.variants)
ok("Step 5 上下文按上游的 1M", real["step-5"]?.limit?.context === 1024000, real["step-5"]?.limit)
ok("Step 5 最大输出按上游 64k", real["step-5"]?.limit?.output === 64000, real["step-5"]?.limit)
ok("Step 5 支持图片视频", JSON.stringify(real["step-5"]?.modalities?.input) === JSON.stringify(["text", "image", "video"]), real["step-5"]?.modalities)
ok("Step 5 推理档位来自上游（五档）", Object.keys(real["step-5"]?.variants ?? {}).join(",") === "low,medium,high,xhigh,max", real["step-5"]?.variants)
ok("Preview 仍保留三档，没有被正式版覆盖", Object.keys(real["step-5-preview"]?.variants ?? {}).join(",") === "low,medium,high", real["step-5-preview"]?.variants)
ok("纯文本模型不带图片", JSON.stringify(real["step-3.5-flash"]?.modalities?.input) === JSON.stringify(["text"]), real["step-3.5-flash"]?.modalities)
ok("3.5 上下文 256K", real["step-3.5-flash"]?.limit?.context === 262144, real["step-3.5-flash"]?.limit)
ok("router 不支持图片", JSON.stringify(real["step-router-v1"]?.modalities?.input) === JSON.stringify(["text"]), real["step-router-v1"]?.modalities)
ok("语音模型保留保守窗口", real["stepaudio-2.5-chat"]?.limit?.context === 32000, real["stepaudio-2.5-chat"]?.limit)

// 上游以后改输出上限时必须覆盖默认表，不能只更新输入上下文
restore = mock([["/models", 200, { data: [{ id: "step-5", max_input_tokens: 1024000, max_output_tokens: 128000, enable_vision_input: true, enable_reason: true, reasoning_effort_support_list: ["low", "max"] }] }]])
const changed = await plugin.provider.models({ models: DEFAULT_MODELS }, { auth: { type: "api", key: "k" } })
restore()
ok("上游 max_output_tokens 覆盖默认输出上限", changed["step-5"]?.limit?.output === 128000, changed["step-5"]?.limit)
ok("上游缩减推理档位时以它为准", Object.keys(changed["step-5"]?.variants ?? {}).join(",") === "low,max", changed["step-5"]?.variants)

// ---- 20. 预计可用 token：纯文字行 + 余额旁边挂一句 ----------------------
{
  // 造一个假的 magpie 配置目录，里面放 usage.jsonl
  const { mkdtempSync, writeFileSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "sftu-"))
  const since = Date.now() - 3 * 86400_000
  writeFileSync(
    join(dir, "usage.jsonl"),
    JSON.stringify({ t: new Date(since).toISOString(), provider: "stepfun-cn", in: 1000, out: 500, cache_read: 4500 }) + "\n",
  )

  const p9 = await StepFunPlanPlugin({ directory: dir }, {})
  // 模拟本周期使用了总额度的百分之一点二。
  const bucket = { type: "subscription", total: "1000000000", remaining: "988000000", used_percent: 1.2, resets_at_ms: Date.now() + 25 * 86400_000 }
  restore = mock([
    ["/usage", 200, { plan: { name: "P" }, quota: { allowed: true, credit_buckets: [bucket] } }],
    ["/v1/accounts", 200, { balance: 20 }],
  ])
  r = await p9.auth.usage(getAuth)
  restore()
  console.log("\n[20] 预计 token →", JSON.stringify(r, null, 1))
  ok("额度窗口 + 现金窗口", r.windows.length === 2, r.windows.map((w) => w.name))
  ok("现金窗口不带 used/limit（否则被当成还剩多少）", r.windows[1]?.used === undefined && r.windows[1]?.limit === undefined, r.windows[1])
  ok("现金窗口有 text 标记", r.windows[1]?.text === true, r.windows[1])
  ok("现金窗口写明余额", /¥20\.00 可用/.test(r.windows[1]?.display ?? ""), r.windows[1]?.display)
  ok("balance 里带预计 token", /¥20\.00 · 约 [\d.]+[BMK] tokens 可用/.test(r.balance ?? ""), r.balance)
  ok("额度行的 display 写明估算依据", /按本周期 [\d.]+[BMK] token 的实际消耗速度估算/.test(r.windows[0]?.display ?? ""), r.windows[0]?.display)
  ok("额度行仍有 credits 计数", /\/\s*[\d.]+[BMK] credits/.test(r.windows[0]?.display ?? ""), r.windows[0]?.display)
}

// ---- 21. 没有账本时不影响额度环 -------------------------------------------
{
  const p10 = await StepFunPlanPlugin({ directory: "" }, {})
  restore = mock([
    ["/usage", 200, { plan: { name: "P" }, quota: { allowed: true, credit_buckets: [{ type: "subscription", total: "1000000000", remaining: "988000000", used_percent: 1.2 }] } }],
    ["/v1/accounts", 200, { balance: 20 }],
  ])
  r = await p10.auth.usage(getAuth)
  restore()
  ok("[21] 没有账本时只有额度环 + 现金窗", r.windows.length === 2 && r.windows[0].name === "月度" && r.windows[1].name === "现金", r.windows)
  ok("[21b] 余额还是正常的", r.balance === "¥20.00", r.balance)
}

// ---- 22. 环下面的短标签 ---------------------------------------------------
{
  const p11 = await StepFunPlanPlugin({}, {})
  restore = mock([
    ["/usage", 200, { plan: { name: "P" }, quota: { allowed: true, credit_buckets: [
      { type: "subscription", total: "1000000000", remaining: "988000000", used_percent: 1.2 },
      { type: "booster", total: "400000000", remaining: "100000000", used_percent: 75 },
    ] } }],
  ])
  r = await p11.auth.usage(getAuth)
  restore()
  ok("[22] 主环标签是短名「月度」", r.windows[0].name === "月度", r.windows[0].name)
  ok("[22b] 加油包也是短名", r.windows[1].name === "加油包", r.windows[1].name)
}

console.log(`\n${cases - fails}/${cases} 通过${fails ? `，${fails} 个失败` : ""}`)
process.exit(fails ? 1 : 0)
