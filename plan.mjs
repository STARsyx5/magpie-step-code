import { grantRing, ring } from "./quota.mjs"

const PROVIDER = "stepfun-plan"

// Step Plan 的 OpenAI 兼容地址；Anthropic 兼容地址是去掉 /v1 的 https://api.stepfun.com/step_plan
const BASE = "https://api.stepfun.com/step_plan/v1"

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

const planTypes = new Set(["subscription", "monthly", "plan", "token_plan", "tokenplan"])
const giftTypes = new Set(["gift", "give", "grant", "bonus", "free", "trial"])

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

export const createPlan = async (_input, options) => {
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
          if (!key) throw new Error("阶跃套餐未登录，请运行 magpie plugin login stepfun-plan 4")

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
            { type: "password", key: "key", message: "阶跃套餐密钥" },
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
            const url = new URL(input instanceof Request ? input.url : input)
            if (url.origin !== new URL(BASE).origin || !url.pathname.startsWith("/step_plan/v1/")) {
              throw new Error("套餐请求地址无效")
            }
            const headers = new Headers(init?.headers)
            // ⚠ StepFun 的 step_plan 端点要的是裸 token：Authorization: <key>。
            // 官方文档写的是 "Authorization: Bearer $STEP_API_KEY"，但实测加 Bearer
            // 会被平台拒掉并回 401 invalid_api_key（换 Token: / AccessToken: 头也不行）。
            // 这里必须盖掉 AI SDK 自己按 apiKey 加的 Bearer 头。
            headers.set("authorization", auth.key)
            const options = { ...init, headers, redirect: "error" }
            const response = await fetch(input, options)
            return replayInputInvalid(response, auth.key, input, options)
          },
        }
      },

      // magpie 自己的钩子：套餐用了多少。这就是卡片上那几个环和趋势线的来源。
      async usage(getAuth, signal) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return { windows: [] }

        const head = { authorization: auth.key, accept: "application/json" }
        let u
        try {
          const r = await fetch(`${BASE}/usage`, { headers: head, signal })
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

        const buckets = Array.isArray(u?.quota?.credit_buckets) ? u.quota.credit_buckets : []
        const pools = u?.quota?.model_pool_rate_limits ?? u?.model_pool_rate_limits
        if (Array.isArray(pools)) out.deepSeekPool = pools.find(pool => pool?.pool_key === "deepseek")
        const subscription = buckets.find(b => planTypes.has(b?.type) && num(b.total) > 0)
        out.windows = []
        if (subscription) {
          const total = num(subscription.total)
          const window = ring("套餐", total, num(subscription.remaining) ?? total, num(subscription.used_percent))
          const edge = atMs(subscription.resets_at_ms) || atMs(subscription.expires_at_ms)
          if (edge) window.resetsAt = new Date(edge).toISOString()
          if (edge > Date.now()) window.span = Math.max(60, Math.round((edge - Date.now()) / 1000))
          out.windows.push(window)
        }
        const grants = buckets.filter(b => giftTypes.has(b?.type)).map(b => ({
          usableNow: b.usable_now !== false,
          creditTotal: b.total,
          creditResidual: b.remaining,
          expireAt: atMs(b.expires_at_ms) / 1000,
        }))
        if (grants.length) out.windows.push(grantRing(grants))
        if (u?.quota?.allowed === false) {
          out.exhausted = true
          out.error = str(u?.quota?.reason) ?? "套餐额度已用完"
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

export const _internal = { PROVIDER, BASE, SEARCH_URL, DEFAULT_MODELS }
