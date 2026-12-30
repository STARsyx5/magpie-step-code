// 验证 400 input_invalid 的原样重试边界：不改请求、不压缩、不重试明确错误。
// 跑法：bun test/retry.mjs
import { StepFunPlanPlugin, _internal } from "../index.mjs"

const plugin = await StepFunPlanPlugin({})
const loader = await plugin.auth.loader(async () => ({ type: "api", key: "k" }))
const url = `${_internal.BASE}/chat/completions`
const requestBody = JSON.stringify({
  model: "step-5",
  messages: [{ role: "user", content: "保持原样" }],
  stream: true,
  max_tokens: 64000,
})
const init = () => ({
  method: "POST",
  headers: { authorization: "Bearer k", "x-test": "keep-me" },
  body: requestBody,
})
const invalid = (format = "json", message = "StepFun Step Plan: The input you provided is invalid (HTTP 400, input_invalid)") => {
  if (format === "sse") {
    return new Response(`event: error\ndata: ${JSON.stringify({ error: { type: "invalid_request_error", message } })}\n\n`, { status: 400 })
  }
  return new Response(JSON.stringify({ error: { type: "invalid_request_error", message } }), { status: 400 })
}
const success = () => new Response(JSON.stringify({ ok: true }), { status: 200 })

let cases = 0
let fails = 0
const ok = (name, cond, extra) => {
  cases++
  if (!cond) fails++
  console.log(`${cond ? "✓" : "✗"} ${name}${cond ? "" : "  ← " + JSON.stringify(extra)}`)
}

async function withMock(handler, fn) {
  const real = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input, options) => {
    calls.push({ input, options })
    return handler(calls.length, input, options)
  }
  try {
    return await fn(calls)
  } finally {
    globalThis.fetch = real
  }
}

// 1. 正常请求只发一次，不额外增加延迟或流量。
await withMock(() => success(), async (calls) => {
  const response = await loader.fetch(url, init())
  ok("[1] 成功请求不重试", calls.length === 1 && response.status === 200, { calls: calls.length, status: response.status })
})

// 2. JSON 格式的泛化 input_invalid 自动重试一次。
await withMock((n) => n === 1 ? invalid() : success(), async (calls) => {
  const response = await loader.fetch(url, init())
  ok("[2] JSON input_invalid 重试后成功", calls.length === 2 && response.status === 200, { calls: calls.length, status: response.status })
})

// 3. 流式 SSE 错误也按同样的严格条件重试。
await withMock((n) => n === 1 ? invalid("sse") : success(), async (calls) => {
  const response = await loader.fetch(url, init())
  ok("[3] SSE input_invalid 重试后成功", calls.length === 2 && response.status === 200, { calls: calls.length, status: response.status })
})

// 4. 第二次仍然失败就结束，绝不循环。
await withMock((n) => n === 1 ? invalid() : invalid("json", "第二次仍然 input_invalid"), async (calls) => {
  const response = await loader.fetch(url, init())
  const body = await response.json()
  ok("[4] 重试仅一次，第二次失败直接返回", calls.length === 2 && response.status === 400 && body.error.message.includes("第二次"), { calls: calls.length, status: response.status })
})

// 5. 内容审核类错误不重试，也不尝试绕过。
await withMock(() => invalid("json", "HTTP 451 censorship_blocked: content blocked"), async (calls) => {
  const response = await loader.fetch(url, init())
  ok("[5] 内容审核不重试", calls.length === 1 && response.status === 400, calls.length)
})

// 6. 明确的上下文超限不靠重试或压缩处理。
await withMock(() => invalid("json", "maximum context length exceeded"), async (calls) => {
  const response = await loader.fetch(url, init())
  ok("[6] 上下文超限不重试", calls.length === 1 && response.status === 400, calls.length)
})

// 7. 认证失败不能重试。
await withMock(() => new Response("unauthorized", { status: 401 }), async (calls) => {
  const response = await loader.fetch(url, init())
  ok("[7] 401 不重试", calls.length === 1 && response.status === 401, calls.length)
})

// 8. 明确写着 API key 无效的 400 不重试。
await withMock(() => invalid("json", "invalid_api_key: Incorrect API key provided"), async (calls) => {
  const response = await loader.fetch(url, init())
  ok("[8] key 无效不重试", calls.length === 1 && response.status === 400, calls.length)
})

// 9. 限流不重试，避免放大请求。
await withMock(() => invalid("json", "rate_limit_exceeded, retry later"), async (calls) => {
  const response = await loader.fetch(url, init())
  ok("[9] 限流不重试", calls.length === 1 && response.status === 400, calls.length)
})

// 10. 没有 input_invalid 标记的普通 400 不猜原因、不重试。
await withMock(() => invalid("json", "Bad Request: malformed parameters"), async (calls) => {
  const response = await loader.fetch(url, init())
  ok("[10] 其它 400 不重试", calls.length === 1 && response.status === 400, calls.length)
})

// 11. 调用方已经取消时不再发出第二个请求。
await withMock(() => invalid(), async (calls) => {
  const controller = new AbortController()
  controller.abort()
  const response = await loader.fetch(url, { ...init(), signal: controller.signal })
  ok("[11] 已取消不重试", calls.length === 1 && response.status === 400, calls.length)
})

// 12. Request 对象不做猜测性的二次发送。
await withMock(() => invalid(), async (calls) => {
  const request = new Request(url, { method: "POST", body: requestBody })
  const response = await loader.fetch(request, init())
  ok("[12] Request 对象不重试", calls.length === 1 && response.status === 400, calls.length)
})

// 13. 流式上传体无法安全原样重放，保留首次响应。
await withMock(() => invalid(), async (calls) => {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(requestBody))
      controller.close()
    },
  })
  const response = await loader.fetch(url, { ...init(), body: stream, duplex: "half" })
  ok("[13] 流式上传体不重试", calls.length === 1 && response.status === 400, calls.length)
})

// 14. 重试遇到网络异常时，返回可读的首次响应，不制造新的错误。
await withMock((n) => {
  if (n === 1) return invalid()
  throw new Error("重试连接失败")
}, async (calls) => {
  const response = await loader.fetch(url, init())
  const body = await response.json()
  ok("[14] 重试网络失败保留首次响应", calls.length === 2 && response.status === 400 && body.error.message.includes("input_invalid"), { calls: calls.length, status: response.status })
})

// 15. 重试必须逐字保留请求体、流式参数和输出上限。
await withMock((n) => n === 1 ? invalid() : success(), async (calls) => {
  const response = await loader.fetch(url, init())
  const second = calls[1]?.options
  const headers = new Headers(second?.headers)
  ok("[15] 重试原样保留 body、认证和参数", response.status === 200 && calls.length === 2 &&
    second?.body === requestBody && second?.method === "POST" &&
    headers.get("authorization") === "k" && headers.get("x-test") === "keep-me" &&
    JSON.parse(second.body).stream === true && JSON.parse(second.body).max_tokens === 64000,
  { calls: calls.length, body: second?.body, headers: Object.fromEntries(headers) })
})

// 16. 用副本识别错误，不能消耗调用方最终收到的响应体。
await withMock((n) => n === 1 ? invalid() : new Response(JSON.stringify({ ok: "第二次响应" }), { status: 200 }), async (calls) => {
  const first = invalid("json", "first input_invalid")
  globalThis.fetch = async (input, options) => {
    calls.push({ input, options })
    return calls.length === 1 ? first : new Response(JSON.stringify({ ok: "第二次响应" }), { status: 200 })
  }
  const response = await loader.fetch(url, init())
  const body = await response.json()
  ok("[16] 首次响应未被消费，第二次响应完整可读", calls.length === 2 && first.bodyUsed === false && body.ok === "第二次响应", { calls: calls.length, firstUsed: first.bodyUsed, body })
})

console.log(`\n${cases - fails}/${cases} 通过${fails ? `，${fails} 个失败` : ""}`)
process.exit(fails ? 1 : 0)
