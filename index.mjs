/**
 * Step Code 的桌面端入口由 stepcode.mjs 提供，以下为套餐入口。
 *
 * 做三件事：
 *   1. 用 Step API Key 登录 Step Plan（Chat Completions；magpie 按需转换成 Messages / Responses），
 *      让所有 Agent 都能选 stepfun-plan/… 的模型（含 Step 5 正式版）；
 *   2. 把官方套餐用量接口读成 magpie 的用量卡片：套餐名、续费/到期时间、
 *      月度 Credit 额度环（真实百分比 + 已用/总额）、加油包等其它额度桶，以及现金余额；
 *   3. 注册 StepFun 网页搜索后端，让没有托管搜索的模型也能联网。
 *
 * 参考文档：
 *   - https://platform.stepfun.com/docs/zh/step-plan/overview
 *   - https://platform.stepfun.com/docs/zh/step-plan/usage
 *   - https://platform.stepfun.com/docs/zh/guides/models/step-5
 *
 * 保留原供应商标识，已有登录和模型选择继续生效。
 */

export { StepCodePlugin } from "./stepcode.mjs"

import { periodStart, tokensSince, tokens as tokenText } from "./token-stat.mjs"

const PROVIDER = "stepfun-plan"

// Step Plan 的 OpenAI 兼容地址；Anthropic 兼容地址是去掉 /v1 的 https://api.stepfun.com/step_plan
const BASE = "https://api.stepfun.com/step_plan/v1"

// 查询按量付费的钱包余额。
const CASH_URL = "https://api.stepfun.com/v1/accounts"

// 网页搜索接口。⚠ 和 chat 通道不同：这里要 Bearer 头，chat 要裸 token。
// 实测这个路径在 Step Plan 通道也通（/step_plan/v1/search），
// 所以搜索费从套餐 credit 扣，不动现金余额。
const SEARCH_URL = "https://api.stepfun.com/step_plan/v1/search"

// 每个网页给模型看多少字。平台的 content 是整页正文，一次搜 8 条就是几十万字，
// 不截会把上下文撑爆。社区插件的做法是 600 字符，这里给到 1500 ——
// StepFun 的 content 质量比搜索结果摘要高，值得多看一点。
const PAGE_CHARS = 1500

const clip = (s, n = PAGE_CHARS) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

// StepFun 偶尔会对完全相同的输入返回 400 input_invalid；原请求重放又能成功。
// 只对这种泛化错误重试一次，绝不改消息、不改输出参数，也不碰上下文设置。
const INPUT_INVALID_400 = /input_invalid|the input you provided is invalid/i
const NO_INPUT_RETRY = /censorship|content(?:_|-|\s)+blocked|moderation|context(?:_|-|\s)+(?:length|window)|(?:maximum|max)(?:_|-|\s)+context|too many tokens|invalid(?:_|-|\s)+(?:api(?:_|-|\s)+)?key|authentication|unauthorized|forbidden|permission denied|quota|rate(?:_|-|\s)+limit|max_tokens|unsupported|not supported/i

async function replayInputInvalid(response, key, input, init) {
  if (response.status !== 400 || init?.signal?.aborted) return response
  // 只重放能原样再发送的请求体；流式上传或 Request 对象不猜、不改。
  const body = init?.body
  const replayable = body === undefined || body === null || typeof body === "string" ||
    body instanceof URLSearchParams || body instanceof ArrayBuffer || ArrayBuffer.isView(body)
  if (!replayable || !(typeof input === "string" || input instanceof URL)) return response

  let detail = ""
  try {
    // 用副本判断，原响应仍然完整返回给调用方。
    detail = await response.clone().text()
  } catch {
    return response
  }
  if (!INPUT_INVALID_400.test(detail) || NO_INPUT_RETRY.test(detail)) return response

  const headers = new Headers(init?.headers)
  headers.set("authorization", key)
  try {
    // 严格一次：第二次无论成功还是失败都直接返回，不循环、不延迟、不压缩。
    return await fetch(input, { ...init, headers })
  } catch {
    // 重试网络失败时保留第一次响应，避免把偶发 400 变成新的连接错误。
    return response
  }
}

/**
 * Step Plan 支持的模型（见 overview 页的「支持的模型」）。
 *
 * limit 里的数字是登录前的默认值，取自官方文档的「规格速览」，并且登录后会被
 * 上游 GET /step_plan/v1/models 的真实规格覆盖（那个接口给 max_input_tokens、
 * max_output_tokens、enable_vision_input、enable_reason、reasoning_effort_support_list）。
 *
 *   step-5             上下文 1M（1024000）、最大输出 64k、文本+图片+视频，
 *                     推理 low/medium/high/xhigh/max（正式版，2026-11 发布）
 *   step-5-preview      上下文 1M（1024000）、最大输出 64k、文本+图片+视频，
 *                     推理 low/medium/high（保留给已有会话，不隐藏）
 *   step-3.7-flash      上下文 256K（262144）、文本+图片+视频
 *   step-3.5-flash      上下文 256K、纯文本
 *   step-3.5-flash-2603 上下文 256K、纯文本
 *   step-router-v1      上下文 256K、纯文本（它是双引擎路由器，通道本身限 256K；
 *                       且 messages 通道不支持图像块）
 *   stepaudio-2.5-*     平台没给窗口大小，这里是保守值
 */
const DEFAULT_MODELS = {
  "step-5": {
    name: "Step 5",
    limit: { context: 1024000, output: 64000 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text", "image", "video"], output: ["text"] },
    variants: { low: {}, medium: {}, high: {}, xhigh: {}, max: {} },
  },
  "step-5-preview": {
    name: "Step 5 Preview",
    limit: { context: 1024000, output: 64000 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text", "image", "video"], output: ["text"] },
    variants: { low: {}, medium: {}, high: {} },
  },
  "step-3.7-flash": {
    name: "Step 3.7 Flash",
    limit: { context: 262144, output: 32000 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text", "image", "video"], output: ["text"] },
    variants: { low: {}, medium: {}, high: {} },
  },
  "step-3.5-flash": {
    name: "Step 3.5 Flash",
    limit: { context: 262144, output: 32000 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text"], output: ["text"] },
    variants: { low: {}, medium: {}, high: {} },
  },
  "step-3.5-flash-2603": {
    name: "Step 3.5 Flash 2603",
    limit: { context: 262144, output: 32000 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text"], output: ["text"] },
    variants: { low: {}, medium: {}, high: {} },
  },
  "step-router-v1": {
    name: "Step Router V1",
    limit: { context: 262144, output: 64000 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text"], output: ["text"] },
  },
  "stepaudio-2.5-realtime": {
    name: "StepAudio 2.5 Realtime",
    limit: { context: 32000, output: 8000 },
    modalities: { input: ["text", "audio"], output: ["text", "audio"] },
  },
  "stepaudio-2.5-chat": {
    name: "StepAudio 2.5 Chat",
    limit: { context: 32000, output: 8000 },
    modalities: { input: ["text", "audio"], output: ["text", "audio"] },
  },
  "stepaudio-2.5-tts": {
    name: "StepAudio 2.5 TTS",
    limit: { context: 8000, output: 8000 },
    modalities: { input: ["text"], output: ["audio"] },
  },
  "stepaudio-2.5-asr": {
    name: "StepAudio 2.5 ASR",
    limit: { context: 32000, output: 8000 },
    modalities: { input: ["audio"], output: ["text"] },
  },
}

// credit_buckets[].type 的中文名。公开文档只说明了 subscription，其余按平台常见的几种列，
// 认不出的用原值，绝不给空名字。
const BUCKET_NAMES = {
  subscription: "月度额度",
  monthly: "月度额度",
  plan: "月度额度",
  token_plan: "月度额度",
  tokenplan: "月度额度",
  booster: "加油包",
  topup: "加油包",
  top_up: "加油包",
  recharge: "加油包",
  gift: "赠送额度",
  give: "赠送额度",
  trial: "试用额度",
  free: "免费额度",
  wallet: "现金钱包",
  prepaid: "预付钱包",
}

// 环下面那行小字用的短名。MiniMax 的卡片写的是「5h」「7d」，
// 这边写「月度」「加油包」，视觉密度一致。
const SHORT_BUCKET_NAMES = {
  subscription: "月度",
  monthly: "月度",
  plan: "月度",
  token_plan: "月度",
  tokenplan: "月度",
  booster: "加油包",
  topup: "加油包",
  top_up: "加油包",
  recharge: "加油包",
  gift: "赠送",
  give: "赠送",
  trial: "试用",
  free: "免费",
  wallet: "钱包",
  prepaid: "预付",
}

const num = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : undefined)

// 平台的时间是 Unix 毫秒；不到 1e12 的按秒算，防止版本换成秒级时间戳后整体错上千年
const atMs = (v) => {
  const n = num(v)
  return n && n > 0 ? (n < 1e12 ? n * 1000 : n) : 0
}

const iso = (v) => {
  const t = atMs(v)
  return t ? new Date(t).toISOString() : undefined
}

// Credit 数量级很大（一次调用可能几百万），压成 1.6B / 617M 这样才好读。
// 只去掉小数点后末尾的零——"150" 里的 0 是有效数字，不能动。
function credits(n) {
  if (n === undefined) return undefined
  const a = Math.abs(n)
  const one = (x) => {
    const s = x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2)
    return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s
  }
  if (a >= 1e9) return `${one(n / 1e9)}B`
  if (a >= 1e6) return `${one(n / 1e6)}M`
  if (a >= 1e3) return `${one(n / 1e3)}K`
  return String(Math.round(n * 100) / 100)
}

export const StepFunPlanPlugin = async (input, options) => {
  // magpie 的配置目录（里面有 usage.jsonl 用量账本）
  const directory = input?.directory ?? input?.worktree ?? ""
  // 卡片上显示的名字。三处来源，优先级从高到低：
  //   1. 插件选项 displayName —— magpie plugin options stepfun-plan '{"displayName":"工作账号"}'，
  //      改完立刻生效，不用重新登录；
  //   2. 登录时填的名字（存在账号的 metadata 里）；
  //   3. 都没有就不显示。隐藏内部账号编号。
  const optName = str((options ?? {}).displayName)
  // 搜索结果返回几条。magpie 的「magpie search count」是全局默认，
  // 插件选项里给 maxResults 就能给 StepFun 单独设一个。
  const maxResults = Math.min(20, Math.max(1, num((options ?? {}).maxResults) ?? 8))

  return {
    // 供应商，以及还没人登录时它有的模型
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: "Step Code · 阶跃套餐",
        npm: "@ai-sdk/openai-compatible", // chat completions；Anthropic 请求由网关转换
        api: BASE,
        models: DEFAULT_MODELS,
      }
    },

    /**
     * magpie 自己的联网搜索后端。
     *
     * 装上后，Claude Code 的 WebSearch、Codex 的 web_search 在没有别的能搜的
     * 供应商时，会走这里 —— 在 Settings › Models › Web search 里能看到它，
     * 也能拖它的顺序，或用 magpie search add / move 调。
     *
     * 为什么不用 searches:true：那个字段只对「转发 Anthropic 或 OpenAI 官方 API」
     * 的供应商有效（文档原话），StepFun 不是。而且 StepFun 明确说了
     * 「Chat Completions 内置 web_search 工具在 step-5-preview 上不可用」，
     * 官方推荐的就是这个独立搜索接口。
     *
     * ⚠ 认证方式和 chat 通道不一样：搜索接口收 Bearer，
     *   chat 通道要裸 token。同一个 key，两种写法。
     */
    search: {
      stepfun: {
        name: "StepFun 网页搜索",
        auth: PROVIDER,
        async execute({ query, count } = {}, ctx = {}) {
          const q = str(query)
          if (!q) throw new Error("query is required")
          const auth = await ctx.getAuth?.()
          const key = auth?.key
          if (!key) throw new Error("StepFun 未登录：magpie plugin login stepfun-plan")

          // num(0) 是 0，用 || 会把它当成"没给"，所以先判 undefined/null
          const told = num(count)
          const n = Math.min(20, Math.max(1, told ?? maxResults))
          const r = await fetch(`${SEARCH_URL}`, {
            method: "POST",
            headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json" },
            body: JSON.stringify({ query: q, n }),
            signal: ctx.abort,
          })
          if (r.status === 401 || r.status === 403) {
            throw Object.assign(new Error("StepFun 拒绝了这个 API Key，请重新登录"), { signIn: "expired" })
          }
          if (r.status === 429) {
            // 限流：magpie 认 retryAfter，它会把这个后端歇一会儿再问
            const e = new Error("StepFun 搜索被限流")
            e.retryAfter = 60
            throw e
          }
          if (!r.ok) throw new Error(`StepFun 搜索返回 HTTP ${r.status}`)

          const j = await r.json()
          const list = Array.isArray(j?.results) ? j.results : []
          // magpie 要的是 [{ title, url, text }]，text 是它读给模型看的正文。
          // 平台给了 content（完整内容）和 snippet（摘要）：content 太长会占爆
          // 上下文，这里优先 content 但截到 PAGE_CHARS，退回 snippet。
          const pages = list
            .filter((x) => typeof x?.url === "string")
            .slice(0, n)
            .map((x) => ({
              title: str(x.title) || x.url,
              url: x.url,
              text: clip(str(x.content) || str(x.snippet) || ""),
            }))
            .filter((p) => p.text)
          if (!pages.length) throw new Error("StepFun 没搜到结果")
          return pages
        },
      },
    },

    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: "api",
          label: "使用阶跃套餐密钥",
          placeholder: "在 platform.stepfun.com → API Key 创建",
          prompts: [
            {
              type: "text",
              key: "displayName",
              message: "这个账号在卡片上显示的名字（可留空）",
              placeholder: "例如 工作账号",
            },
          ],
          // 登录时就校验一遍 key，别等到用起来才报 401
          async authorize(inputs) {
            const key = str(inputs?.key)
            if (!key) return { type: "failed", error: "没填 API Key" }
            try {
              const r = await fetch(`${BASE}/usage`, { headers: { authorization: key } })
              if (r.status === 401 || r.status === 403) {
                return { type: "failed", error: "StepFun 拒绝了这个 API Key，重新拿一把试试" }
              }
              if (!r.ok) return { type: "failed", error: `StepFun 返回 HTTP ${r.status}` }
              const u = await r.json()
              // magpie 拿账号名时依次找 accountId、metadata.email、email，
              // 只有 metadata.email 这个入口能用，所以显示名放进它
              const name = str(inputs?.displayName) ?? str(u?.plan?.name)
              return { type: "success", key, metadata: { email: name } }
            } catch (e) {
              return { type: "failed", error: `连不上 StepFun：${e?.message ?? e}` }
            }
          },
        },
      ],

      // 这个账号的每个请求带上什么
      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return {}
        return {
          baseURL: BASE,
          apiKey: auth.key,
          async fetch(input, init) {
            const headers = new Headers(init?.headers)
            // ⚠ StepFun 的 step_plan 端点要的是裸 token：Authorization: <key>。
            // 官方文档写的是 "Authorization: Bearer $STEP_API_KEY"，但实测加 Bearer
            // 会被平台拒掉并回 401 invalid_api_key（换 Token: / AccessToken: 头也不行）。
            // 这里必须盖掉 AI SDK 自己按 apiKey 加的 Bearer 头。
            headers.set("authorization", auth.key)
            const response = await fetch(input, { ...init, headers })
            return replayInputInvalid(response, auth.key, input, init)
          },
        }
      },

      // magpie 自己的钩子：套餐用了多少。这就是卡片上那几个环和趋势线的来源。
      async usage(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return { windows: [] }

        const head = { authorization: auth.key, accept: "application/json" }
        let u
        try {
          const r = await fetch(`${BASE}/usage`, { headers: head })
          if (r.status === 401 || r.status === 403) {
            throw Object.assign(new Error("StepFun 拒绝了这个 API Key，请重新登录"), { signIn: "expired" })
          }
          if (!r.ok) return { error: `StepFun 套餐用量接口返回 HTTP ${r.status}`, windows: [] }
          u = await r.json()
        } catch (e) {
          if (e?.signIn === "expired") throw e
          return { error: `读不到 StepFun 套餐用量：${e?.message ?? e}`, windows: [] }
        }

        const out = {}

        // 卡片标题右边那行：套餐名 + 到期时间
        const planName = str(u?.plan?.name)
        if (planName) out.plan = planName
        const until = iso(u?.plan?.subscription?.expires_at_ms)
        if (until) out.until = until

        // 账号名：用户填的显示名。没有就不显示，别拿内部 id 充数
        const nick = optName ?? str(auth?.metadata?.email)
        if (nick) out.user = nick

        // 月度额度是 Step Plan 的主窗口：一个 subscription 额度桶，按月到期重置。
        // 有加油包之类的其它桶时，会各自多出一个环。
        const now = Date.now()
        let projectedTokens = 0
        let tokenEstimate = ""
        let tokenBasis = ""
        let cashBalance = ""
        const windows = []
        const buckets = Array.isArray(u?.quota?.credit_buckets) ? u.quota.credit_buckets : []
        let remainingCredits = 0
        let usedCredits = 0
        for (const b of buckets) {
          const total = num(b?.total)
          if (total === undefined || total <= 0) continue

          const left = Math.max(0, Math.min(total, num(b?.remaining) ?? total))
          const used = total - left
          remainingCredits += left
          usedCredits += used
          // 平台直接给了已用百分比就以它为准；没给就按剩余量算
          const told = num(b?.used_percent)
          const pct = told !== undefined ? Math.max(0, Math.min(100, told)) : (used / total) * 100

          const type = String(b?.type ?? "").toLowerCase()
          const w = {
            // 窗口名。MiniMax 的卡片是「5 hours」「7 days」这种英文短名，
            // 这里用「月度」这种中文短名，视觉密度一致。
            name: SHORT_BUCKET_NAMES[type] ?? BUCKET_NAMES[type] ?? (type || "额度"),
            used: pct,
            amount: used,
            limit: total,
            unit: "credits",
            display: `${credits(used)} / ${credits(total)} credits`,
            // 第一个桶是主窗口，其余是附带的（magpie 用 aside 区分：
            // 主窗口进路由决策，附带的只显示不参与）
            aside: buckets.length > 1 ? true : undefined,
          }

          // 月额度不按固定时刻重置，而是到期续费：有 resets_at_ms 就用它，
          // 没有（文档说"不重置时为 null"）就退化到这个桶自己的到期时间
          const reset = atMs(b?.resets_at_ms)
          const end = atMs(b?.expires_at_ms)
          const edge = reset || end
          if (edge) w.resetsAt = new Date(edge).toISOString()
          // 平台不给本周期起始时刻，窗口长度只能按"距下次重置还有多久"近似
          if (edge > now) w.span = Math.max(60, Math.round((edge - now) / 1000))

          windows.push(w)
        }

        // 预计还能用多少 token：把平台的 credit 和本机的实际 token 消耗对上。
        // 平台的用量接口只给 credit，不给 token，所以得从 magpie 自己的用量账本
        // （usage.jsonl）里数这个周期实际跑了多少 token，再反推每个 credit 值多少 token。
        //
        // 这是「按当前用量结构」的估算：缓存命中占比一变，这个比值就变，
        // 所以卡上写的是估算，不是平台的官方数字。
        if (remainingCredits > 0 && usedCredits > 0 && directory) {
          try {
            const since = periodStart(atMs(buckets[0]?.resets_at_ms) || atMs(buckets[0]?.expires_at_ms))
            const { tokens: spentTokens } = tokensSince(directory, since)
            if (spentTokens > 0) {
              const perCredit = spentTokens / usedCredits
              projectedTokens = remainingCredits * perCredit
              // 这一行用 text:true，magpie 会把它渲染成纯文字行而不是环，
              // 放在额度环下面，不抢主环的视觉
              // text:true 的窗口在 magpie 里渲染成一行纯文字，不画环。
              // 这一行挂在额度环下面，位置和 MiniMax 卡片的「余额」行同级，
              // 不抢主环的视觉。
              tokenEstimate = `约 ${tokenText(projectedTokens)} tokens`
              tokenBasis = `按本周期 ${tokenText(spentTokens)} token 的实际消耗速度估算`
              // 依据写在额度行里（那一行有整行宽度，不会被截断）
              if (windows[0]) windows[0].display += ` · ${tokenBasis}`

              // magpie 的窗口区是固定两列的网格（grid-template-columns:
              // repeat(2, 1fr)），所以第二个窗口会落在右格，
              // 和 MiniMax 那张卡片的「5 小时 | 7 天」一样的排布。
              //
              // 这一格放的是现金钱包（按量付费的余额）——它和套餐额度是两笔
              // 独立的钱，分开显示才说得清。
              //
              // text 窗口在 magpie 前端是这么画的：
              //   quotaNoShare(w) → 有 text 就当「没有百分比」的行，
              //   quotaText(w)     → 直接显示 w.display 原文。
              // 所以不要给 used / limit / amount，给了会被当成还剩多少来算。


            }
          } catch {
            // 读不到账本就算了，额度环照常显示
          }
        }

        out.windows = windows

        // 额度真的用尽时，把平台的原因显示出来（不涉及重新登录，不会被当成登录失效）
        if (u?.quota?.allowed === false) {
          out.error = str(u?.quota?.reason) ?? "套餐额度已用完，等月度重置或加加油包"
        }

        // 现金钱包：按量付费那部分余额。接口不在公开文档里，失败就安静跳过
        try {
          const r = await fetch(CASH_URL, { headers: head })
          if (r.ok) {
            const a = await r.json()
            const v = num(a?.balance ?? a?.availableBalance)
            if (v !== undefined) {
              cashBalance = `¥${v.toFixed(2)}`
              out.balance = `¥${v.toFixed(2)}`
            }
          }
        } catch {
          // 现金余额只是锦上添花，读不到不影响上面的额度环
        }

        // 现金钱包占第二个窗口格。放在额度环右边，
        // 和 MiniMax 那张卡片的「5 小时 | 7 天」一样的两列排布。
        //
        // 这一格写两件事：现金余额，和按本周期消耗速度算出的预计可用 token。
        // 现金余额没有百分比可画（text 窗口 magpie 不画进度条），所以这里给的是
        // 两行纯文字——额度环在左边已经画了那条进度条。
        windows.push({
          name: "现金",
          text: true,
          display: [
            cashBalance ? `${cashBalance} 可用（按量付费另算）` : "现金余额读不到",
            tokenEstimate ? `预计还能用 ${tokenEstimate}` : "",
          ]
            .filter(Boolean)
            .join(" · "),
        })

        // 卡片右下角那块大字区放的是 balance。现金余额和预计 token 并排写，

        if (tokenEstimate) {
          const est = `${tokenEstimate} 可用`
          out.balance = out.balance ? `${out.balance} · ${est}` : est
        }

        return out
      },
    },

    // 向 StepFun 问这个账号实际上有哪些模型，以及它们真实的规格
    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const base = provider?.models ?? DEFAULT_MODELS
        if (auth?.type !== "api" || !auth.key) return base
        try {
          const r = await fetch(`${BASE}/models`, { headers: { authorization: auth.key } })
          if (!r.ok) return base // 拉不到就保留默认列表
          const j = await r.json()
          const list = Array.isArray(j?.data) ? j.data : []
          if (!list.length) return base
          return Object.fromEntries(
            list
              .filter((m) => typeof m?.id === "string")
              .map((m) => {
                const id = m.id
                const known = base[id] ?? {}
                const out = { ...known, id, name: known.name ?? id }

                // 上游给的规格比硬编码准，直接采信：
                //   max_input_tokens            → 上下文窗口
                //   max_output_tokens           → 最大输出（Step 5 起上游开始返回）
                //   enable_vision_input         → 能不能吃图片（开了就有视频，视频走图片块）
                //   enable_reason               → 是不是推理模型
                //   reasoning_effort_support_list → 推理档位（Step 5 正式版多两档）
                const limit = { ...(known.limit ?? {}) }
                const ctx = num(m.max_input_tokens)
                if (ctx) limit.context = ctx
                const output = num(m.max_output_tokens)
                if (output) limit.output = output
                if (ctx || output) out.limit = limit
                if (typeof m.enable_vision_input === "boolean") {
                  out.modalities = {
                    input: m.enable_vision_input ? ["text", "image", "video"] : ["text"],
                    output: known.modalities?.output ?? ["text"],
                  }
                }
                if (typeof m.enable_reason === "boolean") out.reasoning = m.enable_reason
                const eff = Array.isArray(m.reasoning_effort_support_list) ? m.reasoning_effort_support_list : []
                if (eff.length) out.variants = Object.fromEntries(eff.map((e) => [e, {}]))

                return [id, out]
              }),
          )
        } catch {
          return base
        }
      },
    },
  }
}

// 测试用的内部件。入口模块导出的每个函数都会被 magpie 当作一个插件调用，
// 所以辅助函数只能放在这个对象上导出（社区插件的惯例）。
export const _internal = { PROVIDER, BASE, CASH_URL, SEARCH_URL, DEFAULT_MODELS, BUCKET_NAMES, credits, atMs, clip }
