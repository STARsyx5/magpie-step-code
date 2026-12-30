// 由阶跃编程桌面端加载。只运行模型，工具调用由发起对话的应用处理。
import { createServer } from "node:http"
import { createHash, randomBytes } from "node:crypto"
import { dirname, join } from "node:path"
import { writeFile, rename } from "node:fs/promises"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import * as sdk from "@step-harness/coding-agent"

const instance = Symbol.for("magpie.stepcode.desktop.v1")
const authPath = sdk.getStepAuthPath()
const descriptor = join(dirname(authPath), "magpie-desktop.json")

function fail(res, status, message) {
  if (res.headersSent) return res.destroy()
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" })
  res.end(JSON.stringify({ error: { message } }))
}

async function getRuntime(credential) {
  const profile = sdk.resolveStepLoginProfiles().find(p => p.id === credential.profile)
  const runtime = await sdk.ModelRuntime.create({
    credentials: sdk.AuthStorage.inMemory({ step: credential }),
    modelsPath: null,
    includeDefaultBuiltins: false,
  })
  runtime.registerProvider("step", sdk.createStepProviderConfig({ apiBaseUrl: profile.baseUrl }))
  await runtime.refresh({ providers: ["step"], signal: AbortSignal.timeout(15000) })
  if (!runtime.getModels().length) throw new Error("模型目录暂不可用")
  return runtime
}

let cache
function catalog(credential) {
  if (cache?.access === credential.access && cache.until > Date.now()) return cache.pending
  const pending = getRuntime(credential)
  cache = { access: credential.access, until: Date.now() + 120000, pending }
  pending.catch(() => { if (cache?.pending === pending) cache = undefined })
  return pending
}

async function handle(req, res, link) {
  if (req.method === "GET" && req.url === "/status") return res.end(link.id)
  if (req.method !== "POST" || req.url !== "/chat/completions" ||
      req.headers.authorization !== "Bearer " + link.secret) {
    return fail(res, 403, "本机连接验证失败")
  }
  const credential = sdk.readStepLoginCredential(authPath)
  if (!credential?.uid || !["step_plan", "step_plan_oversea"].includes(credential.profile)) {
    return fail(res, 401, "请在桌面端登录阶跃套餐账号")
  }
  const account = createHash("sha256").update(credential.profile + ":" + credential.uid).digest("hex")
  if (req.headers["x-account"] !== account) return fail(res, 401, "桌面端已切换账号，请重新登录插件")

  const chunks = []
  let length = 0
  for await (const chunk of req) {
    length += chunk.length
    if (length > 64 * 1024 * 1024) return fail(res, 413, "请求超过 64 兆字节")
    chunks.push(chunk)
  }
  let body
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")) }
  catch { return fail(res, 400, "请求内容无法解析") }
  if (!Array.isArray(body?.messages) || typeof body.model !== "string") return fail(res, 400, "缺少消息或模型")

  const controller = new AbortController()
  res.on("close", () => { if (!res.writableEnded) controller.abort() })
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(1800000)])
  const [runtime, grants] = await Promise.all([
    catalog(credential),
    sdk.getStepCreditGrants({ signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]) }),
  ])
  if (grants.status !== "ready") return fail(res, 503, "暂时查不到活动额度，请检查桌面端登录")
  const now = Date.now() / 1000
  const available = grants.result.grants.some(g => g.usableNow && Number(g.creditResidual) > 0 &&
    (!g.expireAt || Number(g.expireAt) > now))
  if (!available) return fail(res, 402, "当前没有可用赠额，已停止调用")
  const model = runtime.getModel("step", body.model)
  if (!model) return fail(res, 400, "当前桌面端没有该模型，请刷新模型列表")
  if (sdk.readStepLoginCredential(authPath)?.access !== credential.access) {
    return fail(res, 401, "登录已变更，请重新连接")
  }

  // 由桌面端的模型运行时负责鉴权、发起请求和处理取消。将原始响应同步给网关，
  // 保留流式工具参数、推理片段与用量字段。上游地址和请求头只取自官方运行时。
  let forwarding
  const events = runtime.stream(model, { messages: [] }, {
    signal,
    maxRetries: 0,
    onPayload: () => body,
    async fetch(url, init) {
      const response = await fetch(url, { ...init, redirect: "error" })
      const headers = { "content-type": response.headers.get("content-type") || "application/json" }
      if (response.headers.has("retry-after")) headers["retry-after"] = response.headers.get("retry-after")
      res.writeHead(response.status, headers)
      if (!response.body) res.end()
      else {
        forwarding = pipeline(Readable.fromWeb(response.clone().body), res, { signal })
        forwarding.catch(() => controller.abort())
      }
      return response
    },
  })
  for await (const event of events) {
    if (event.type === "error" && !res.headersSent) return fail(res, 502, "桌面端模型请求失败，请检查网络和登录")
  }
  if (forwarding) await forwarding
  if (!res.headersSent) fail(res, 502, "桌面端没有返回模型响应")
}

export default function desktopBridge() {
  if (process.env.STEPCODE_HOST !== "desktop" || globalThis[instance]) return
  const link = { id: randomBytes(24).toString("hex"), secret: randomBytes(32).toString("hex") }
  const server = createServer((req, res) => {
    handle(req, res, link).catch(() => fail(res, 502, "桌面端连接失败，请检查模型目录、网络及登录状态"))
  })
  globalThis[instance] = server
  server.on("error", () => { delete globalThis[instance] })
  server.listen(0, "127.0.0.1", async () => {
    const temp = descriptor + "." + process.pid
    try {
      await writeFile(temp, JSON.stringify({ ...link, port: server.address().port }), { mode: 0o600 })
      await rename(temp, descriptor)
    } catch {
      server.close()
      delete globalThis[instance]
    }
  })
  server.unref()
}
