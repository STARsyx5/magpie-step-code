// 用 mock 数据验证插件的 usage 解析：文档示例、多桶、缺字段、各种失败路径。
// 跑法：bun test/usage.mjs（在插件目录的上一级）
import { createPlan, _internal } from "../plan.mjs"

const { DEFAULT_MODELS } = _internal
const plugin = await createPlan({})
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
    name: "示例月付",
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
])
let r = await plugin.auth.usage(getAuth)
restore()
console.log("\n[1] 文档示例 →", JSON.stringify(r, null, 1))
ok("套餐名", r.plan === "示例月付", r.plan)
ok("到期时间", r.until === new Date(soon).toISOString(), r.until)
ok("没给显示名就不显示账号名（不摆内部 id）", r.user === undefined, r.user)
ok("单独套餐只显示一个环", r.windows.length === 1, r.windows)
ok("套餐环标签", r.windows[0]?.name === "套餐", r.windows[0])
ok("百分比取官方 used_percent", r.windows[0]?.used === 38.5625, r.windows[0]?.used)
ok("已用量", r.windows[0]?.amount === 617, r.windows[0]?.amount)
ok("总量", r.windows[0]?.limit === 1600, r.windows[0]?.limit)
ok("单位为元", r.windows[0]?.unit === "元", r.windows[0]?.unit)
ok("重置时间退化到到期", r.windows[0]?.resetsAt === new Date(soon).toISOString(), r.windows[0]?.resetsAt)
ok("计数显示", r.windows[0]?.display === "剩余 ¥983.00 / ¥1,600.00", r.windows[0]?.display)
ok("窗口跨度>0", r.windows[0]?.span > 0, r.windows[0]?.span)

// ---- 2. 多个额度桶（订阅 + 加油包）--------------------------------------
const multi = doc()
multi.quota.credit_buckets.push({ type: "booster", total: "200000000", remaining: "50000000", used_percent: 75, expires_at_ms: soon })
restore = mock([["/usage", 200, multi]])
r = await plugin.auth.usage(getAuth)
restore()
console.log("\n[2] 两个桶 →", JSON.stringify(r.windows, null, 1))
ok("加油包不增加第三个环", r.windows.length === 1 && r.windows[0].limit === 1600, r.windows)

// ---- 3. 没给 used_percent，按 remaining 反算 -----------------------------
const noPct = doc()
noPct.quota.credit_buckets = [{ type: "subscription", total: "1000", remaining: "250", expires_at_ms: soon }]
restore = mock([["/usage", 200, noPct]])
r = await plugin.auth.usage(getAuth)
restore()
ok("\n[3] 缺 used_percent 时按剩余算 75%", r.windows[0]?.used === 75, r.windows[0]?.used)

// ---- 4. 过滤其他类型 ---------------------------------
const weird = doc()
weird.quota.credit_buckets = [{ type: "spring_sale", total: "10", remaining: "4", expires_at_ms: soon }]
restore = mock([["/usage", 200, weird]])
r = await plugin.auth.usage(getAuth)
restore()
ok("[4] 陌生类型不会计入套餐", r.windows.length === 0, r.windows)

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

// ---- 9. 只显示套餐与合计赠额
const gifts = doc()
gifts.quota.credit_buckets.unshift({ type: "gift", total: 3000000, remaining: 2000000 })
gifts.quota.credit_buckets.push({ type: "bonus", total: 2000000, remaining: 1500000 })
restore = mock([["/usage", 200, gifts]])
r = await plugin.auth.usage(getAuth)
restore()
ok("[9] 两个环按固定顺序显示", r.windows.map(w => w.name).join() === "套餐,赠额", r.windows)
ok("赠额合计并换算成人民币", r.windows[1].display === "剩余 ¥3.50 / ¥5.00", r.windows)
ok("卡片没有独立钱包行", !r.balance && r.windows.every(w => !w.text), r)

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
])
r = await plugin.auth.usage(getAuth)
restore()
ok("[15] 套餐名", r.plan === "示例季付", r.plan)
ok("季付到期时间", r.until === new Date(expires).toISOString(), r.until)
ok("没给显示名就不显示账号名", r.user === undefined, r.user)
ok("百分比取平台精度", r.windows[0]?.used === 0.12345675, r.windows[0]?.used)
ok("已用积分", r.windows[0]?.amount === 2.469135, r.windows[0]?.amount)
ok("总积分", r.windows[0]?.limit === 2000, r.windows[0]?.limit)
ok("计数显示", r.windows[0]?.display === "剩余 ¥1,997.53 / ¥2,000.00", r.windows[0]?.display)
ok("月度重置时间", r.windows[0]?.resetsAt === new Date(soon).toISOString(), r.windows[0]?.resetsAt)
ok("窗口跨度大于零", r.windows[0]?.span > 0, r.windows[0]?.span)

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
  const p2 = await createPlan({}, { displayName: "工作账号" })
  restore = mock([["/usage", 200, doc()]])
  r = await p2.auth.usage(getAuth)
  restore()
  ok("\n[17] 选项里的 displayName 显示在卡片上", r.user === "工作账号", r.user)
}
{
  const p3 = await createPlan({}, {})
  restore = mock([["/usage", 200, doc()]])
  r = await p3.auth.usage(async () => ({ type: "api", key: "k", metadata: { email: "登录时填的名字" } }))
  restore()
  ok("[17b] 没有选项时用登录时存下的名字", r.user === "登录时填的名字", r.user)
}
{
  const p4 = await createPlan({}, {})
  restore = mock([["/usage", 200, doc()]])
  r = await p4.auth.usage(async () => ({ type: "api", key: "k" }))
  restore()
  ok("[17c] 都没有时不显示账号名", r.user === undefined, r.user)
}

// ---- 18. 登录时的 authorize：校验 key，顺手存下显示名 --------------------
{
  const p5 = await createPlan({}, {})
  restore = mock([["/usage", 200, doc()]])
  const res = await p5.auth.methods[0].authorize({ key: "k", displayName: "我的号" })
  restore()
  ok("\n[18] authorize 成功时存下显示名", res.type === "success" && res.key === "k" && res.metadata?.email === "我的号", res)
}
{
  const p6 = await createPlan({}, {})
  restore = mock([["/usage", 200, doc()]])
  const res = await p6.auth.methods[0].authorize({ key: "k" })
  restore()
  ok("[18b] 没填名字时退回套餐名", res.metadata?.email === "示例月付", res)
}
{
  const p7 = await createPlan({}, {})
  restore = mock([["/usage", 401, { error: "Incorrect API key provided" }]])
  const res = await p7.auth.methods[0].authorize({ key: "bad" })
  restore()
  ok("[18c] key 无效时登录当场失败", res.type === "failed" && typeof res.error === "string", res)
}
{
  const p8 = await createPlan({}, {})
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

console.log(`\n${cases - fails}/${cases} 通过${fails ? `，${fails} 个失败` : ""}`)
process.exit(fails ? 1 : 0)
