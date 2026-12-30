// search 钩子的测试：正常返回、认证头、错误路径、截断
// 跑法：bun test/search.mjs
import { StepFunPlanPlugin, _internal } from "../index.mjs"

const { SEARCH_URL } = _internal
const plugin = await StepFunPlanPlugin({ directory: "" }, {})
const search = plugin.search.stepfun

let cases = 0
let fails = 0
const ok = (name, cond, extra) => {
  cases++
  if (!cond) fails++
  console.log(`${cond ? "✓" : "✗"} ${name}${cond ? "" : "  ← " + JSON.stringify(extra)}`)
}

function mock(map) {
  const real = globalThis.fetch
  let seen = null
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    const hit = map.find(([k]) => u.includes(k))
    if (!hit) throw new Error(`mock 没料到这个请求：${u}`)
    const [_, status, body] = hit
    seen = { url: u, headers: init?.headers, body: init?.body }
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
  }
  return {
    restore: () => {
      globalThis.fetch = real
    },
    get seen() {
      return seen
    },
  }
}

// 平台 /step_plan/v1/search 的真实响应形状
const REPLY = {
  query: "北京天气",
  category: "",
  results: [
    {
      url: "https://example.com/a",
      position: 1,
      title: "北京天气",
      time: "2026-11-29T00:07:35",
      snippet: "短摘要",
      content: "完整正文".repeat(500),
    },
    { url: "https://example.com/b", position: 2, title: "第二条", snippet: "只有摘要，没有 content" },
    { url: "https://example.com/c", position: 3, title: "没有文字的一条", snippet: "" },
  ],
}

// ---- 1. 正常返回 ----------------------------------------------------------
{
  const m = mock([[SEARCH_URL, 200, REPLY]])
  const pages = await search.execute({ query: "北京天气", count: 3 }, { getAuth: async () => ({ type: "api", key: "k" }) })
  m.restore()
  console.log("\n[1] 返回 →", JSON.stringify(pages.map((p) => ({ title: p.title, url: p.url, len: p.text.length })), null, 1))
  ok("返回数组", Array.isArray(pages), pages)
  ok("条数 = count", pages.length === 2, pages.length) // 第三条没有文字被过滤
  ok("字段是 title/url/text", pages[0] && typeof pages[0].title === "string" && typeof pages[0].url === "string" && typeof pages[0].text === "string", pages[0])
  ok("优先用 content", pages[0].text.startsWith("完整正文"), pages[0].text.slice(0, 20))
  ok("没有 content 时用 snippet", pages[1].text === "只有摘要，没有 content", pages[1])
  ok("URL 保留", pages[0].url === "https://example.com/a", pages[0])
}

// ---- 2. 长正文被截断 -----------------------------------------------------
{
  const m = mock([[SEARCH_URL, 200, REPLY]])
  const pages = await search.execute({ query: "x", count: 3 }, { getAuth: async () => ({ type: "api", key: "k" }) })
  m.restore()
  ok("[2] 长正文截到 PAGE_CHARS 内", pages[0].text.length <= 1500, pages[0].text.length)
  ok("[2b] 截断时有省略号", pages[0].text.endsWith("…"), pages[0].text.slice(-5))
}

// ---- 3. 认证头必须是 Bearer（chat 通道要裸 token，这里不一样）-------------
{
  const m = mock([[SEARCH_URL, 200, REPLY]])
  await search.execute({ query: "x", count: 3 }, { getAuth: async () => ({ type: "api", key: "secret-key" }) })
  const h = m.seen?.headers
  m.restore()
  const auth = h instanceof Headers ? h.get("authorization") : (h?.authorization ?? h?.Authorization)
  ok("[3] 认证头是 Bearer", auth === "Bearer secret-key", auth)
}

// ---- 4. 请求体带 query 和 n ----------------------------------------------
{
  const m = mock([[SEARCH_URL, 200, REPLY]])
  await search.execute({ query: "杭州天气", count: 5 }, { getAuth: async () => ({ type: "api", key: "k" }) })
  const body = JSON.parse(m.seen?.body ?? "{}")
  m.restore()
  ok("[4] 请求带 query", body.query === "杭州天气", body)
  ok("[4b] 请求带 n", body.n === 5, body)
  ok("[4c] 发到 Step Plan 通道", m.seen?.url.includes("/step_plan/"), m.seen?.url)
}

// ---- 5. 401 → 抛 signIn:expired，让 magpie 标记重新登录 -------------------
{
  const m = mock([[SEARCH_URL, 401, { error: "nope" }]])
  let threw
  await search.execute({ query: "x" }, { getAuth: async () => ({ type: "api", key: "bad" }) }).catch((e) => {
    threw = e
  })
  m.restore()
  ok("[5] 401 抛带 signIn 的错误", threw?.signIn === "expired", threw?.signIn)
}

// ---- 6. 429 → 带 retryAfter，magpie 会把这个后端歇一会儿 -----------------
{
  const m = mock([[SEARCH_URL, 429, { error: "rate limited" }]])
  let threw
  await search.execute({ query: "x" }, { getAuth: async () => ({ type: "api", key: "k" }) }).catch((e) => {
    threw = e
  })
  m.restore()
  ok("[6] 429 带 retryAfter", typeof threw?.retryAfter === "number" && threw.retryAfter > 0, threw?.retryAfter)
}

// ---- 7. 500 / 空结果 -----------------------------------------------------
{
  const m = mock([[SEARCH_URL, 500, { error: "boom" }]])
  let threw
  await search.execute({ query: "x" }, { getAuth: async () => ({ type: "api", key: "k" }) }).catch((e) => {
    threw = e
  })
  m.restore()
  ok("[7] HTTP 500 时报错", /HTTP 500/.test(threw?.message ?? ""), threw?.message)
}
{
  const m = mock([[SEARCH_URL, 200, { query: "x", results: [] }]])
  let threw
  await search.execute({ query: "x" }, { getAuth: async () => ({ type: "api", key: "k" }) }).catch((e) => {
    threw = e
  })
  m.restore()
  ok("[7b] 空结果时报错", /没搜到结果/.test(threw?.message ?? ""), threw?.message)
}

// ---- 8. 没登录 / 空 query -------------------------------------------------
{
  let threw
  await search.execute({ query: "x" }, { getAuth: async () => ({ type: "api" }) }).catch((e) => {
    threw = e
  })
  ok("[8] 没 key 时报错并说明怎么登录", /未登录/.test(threw?.message ?? "") && /plugin login/.test(threw?.message ?? ""), threw?.message)
}
{
  let threw
  await search.execute({ query: "   " }, { getAuth: async () => ({ type: "api", key: "k" }) }).catch((e) => {
    threw = e
  })
  ok("[8b] 空 query 报错", /query is required/.test(threw?.message ?? ""), threw?.message)
}

// ---- 9. 网络断开 ---------------------------------------------------------
{
  const real = globalThis.fetch
  globalThis.fetch = async () => {
    throw new Error("connect ETIMEDOUT")
  }
  let threw
  await search.execute({ query: "x" }, { getAuth: async () => ({ type: "api", key: "k" }) }).catch((e) => {
    threw = e
  })
  globalThis.fetch = real
  ok("[9] 网络异常时往外抛（magpie 会换下一个搜索后端）", !!threw, threw?.message)
}

// ---- 10. count 越界时夹到 1~20 -------------------------------------------
{
  for (const [given, want] of [[0, 1], [-5, 1], [99, 20], [undefined, 8], ["abc", 8]]) {
    const m = mock([[SEARCH_URL, 200, REPLY]])
    await search.execute({ query: "x", count: given }, { getAuth: async () => ({ type: "api", key: "k" }) })
    const n = JSON.parse(m.seen?.body ?? "{}").n
    m.restore()
    ok(`[10] count=${JSON.stringify(given)} → n=${want}`, n === want, n)
  }
}

console.log(`\n${cases - fails}/${cases} 通过${fails ? `，${fails} 个失败` : ""}`)
process.exit(fails ? 1 : 0)
