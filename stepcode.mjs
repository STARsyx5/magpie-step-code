import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { constants, existsSync, readFileSync } from "node:fs"
import { copyFile, mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"

const id = "stepcode"
const baseURL = "https://stepcode.invalid/v1"
const offline = "请启动 Step Code 桌面端，打开一个已有会话以加载本机扩展"
const fallback = {
  "step-5": {
    id: "step-5", name: "Step 5", reasoning: true,
    limit: { context: 1024000, output: 128000 },
    modalities: { input: ["text", "image"], output: ["text"] },
  },
}

// 使用桌面端自带的登录与额度接口，兼容自定义安装目录。
function installation() {
  if (process.env.MAGPIE_STEPCODE_DIR) return process.env.MAGPIE_STEPCODE_DIR
  const uninstall = "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\bb4bd39e-3ea9-51da-9af6-3dd38f4cfa16"
  for (const hive of ["HKCU", "HKLM"]) {
    try {
      const output = execFileSync(join(process.env.SystemRoot, "System32", "reg.exe"),
        ["query", hive + "\\" + uninstall, "/v", "DisplayIcon"],
        { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })
      const icon = output.match(/REG_SZ\s+(.+)/)?.[1].trim()
      if (icon && existsSync(icon)) return dirname(icon)
    } catch { /* 继续检查其他安装位置 */ }
  }
  return join(process.env.LOCALAPPDATA || "", "Programs", "StepCode")
}

let sdkPromise
function desktopSdk() {
  const file = join(installation(), "resources/server/node_modules/@step-harness/web/dist/bundle/index.js")
  if (!existsSync(file)) throw new Error("找不到阶跃编程桌面端，请检查安装目录或设置 MAGPIE_STEPCODE_DIR")
  return import(pathToFileURL(file).href)
}

function sdk() {
  return sdkPromise ??= desktopSdk()
}

function accountKey(client) {
  const credential = client.readStepLoginCredential(client.getStepAuthPath())
  if (!credential?.uid || !["step_plan", "step_plan_oversea"].includes(credential.profile)) return
  return createHash("sha256").update(credential.profile + ":" + credential.uid).digest("hex")
}

function verify(client, auth) {
  if (!auth?.key || auth.key !== accountKey(client)) throw new Error("桌面账号已退出或切换，请重新登录插件")
}

async function signedIn(client) {
  const key = accountKey(client)
  if (!key) throw new Error("请使用阶跃套餐账号登录桌面端")
  const authPath = client.getStepAuthPath()
  const state = await client.getStepLoginStatus({ authPath, env: { ...process.env, STEP_API_KEY: undefined } })
  if (state.validity !== "valid" || accountKey(client) !== key) throw new Error("账号验证失败，请检查网络或重新授权")
  const extensions = join(dirname(authPath), "agent", "extensions")
  await mkdir(extensions, { recursive: true })
  try {
    await copyFile(new URL("./desktop.js", import.meta.url), join(extensions, "magpie-stepcode.js"), constants.COPYFILE_EXCL)
  } catch (error) {
    if (error.code !== "EEXIST") throw new Error("桌面扩展安装失败，请检查阶跃编程目录的写入权限")
  }
  // 喜鹊只保存账号指纹，登录凭据由阶跃编程管理。
  return { type: "success", key, metadata: { email: "桌面端账号" } }
}

async function browser(client, profile, signal) {
  const controller = new AbortController()
  const lifetime = AbortSignal.any([controller.signal, AbortSignal.timeout(600000), ...(signal ? [signal] : [])])
  const { promise: url, resolve, reject } = Promise.withResolvers()
  const login = client.loginStepInBrowser({
    authPath: client.getStepAuthPath(), profile, signal: lifetime, onAuthUrl: resolve,
  })
  login.catch(() => reject(new Error("桌面端登录失败，请重新发起授权")))
  return {
    url: await url, method: "auto",
    instructions: "请在阶跃星辰官方页面确认登录，此操作会登录本机桌面端。",
    async callback(_code, context = {}) {
      const abort = () => controller.abort()
      context.signal?.addEventListener("abort", abort, { once: true })
      if (context.signal?.aborted) abort()
      try {
        await login
        lifetime.throwIfAborted()
        return await signedIn(client)
      }
      catch { return { type: "failed", error: "登录已取消、超时或未获授权" } }
      finally { context.signal?.removeEventListener("abort", abort) }
    },
  }
}

function method(label, profile) {
  return {
    type: "oauth", label,
    async authorize(_inputs, { signal } = {}) {
      const client = await sdk()
      if (profile || !accountKey(client)) return browser(client, profile || "step_plan", signal)
      return {
        url: "", method: "auto", instructions: "正在连接本机账号。首次登录后请在桌面端打开一个已有会话。",
        callback: () => signedIn(client),
      }
    },
  }
}

async function forward(client, auth, input, init) {
  verify(client, auth)
  const request = new Request(input, init)
  if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") {
    return Response.json({ error: { message: "仅支持对话请求" } }, { status: 400 })
  }
  let link
  let origin
  try {
    link = JSON.parse(readFileSync(join(dirname(client.getStepAuthPath()), "magpie-desktop.json"), "utf8"))
    if (!Number.isInteger(link.port) || !link.id || !link.secret) throw new Error(offline)
    origin = "http://127.0.0.1:" + link.port
    const status = await fetch(origin + "/status", {
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(2000)]), redirect: "error",
    })
    if (!status.ok || await status.text() !== link.id) throw new Error(offline)
  } catch {
    request.signal.throwIfAborted()
    throw new Error(offline)
  }
  return fetch(origin + "/chat/completions", {
    method: "POST", signal: request.signal, redirect: "error",
    headers: { "content-type": "application/json", authorization: "Bearer " + link.secret, "x-account": auth.key },
    body: await request.arrayBuffer(),
  })
}

async function models(_provider, { auth } = {}) {
  if (!auth?.key) return fallback
  const client = await sdk()
  verify(client, auth)
  const credential = client.readStepLoginCredential(client.getStepAuthPath())
  const profile = client.resolveStepLoginProfiles().find(p => p.id === credential.profile)
  const runtime = await client.ModelRuntime.create({
    credentials: client.AuthStorage.inMemory({ step: credential }), modelsPath: null, includeDefaultBuiltins: false,
  })
  runtime.registerProvider("step", client.createStepProviderConfig({ apiBaseUrl: profile.baseUrl }))
  await runtime.refresh({ providers: ["step"], signal: AbortSignal.timeout(10000) })
  const list = runtime.getModels().filter(m => m.provider === "step")
  if (!list.length) throw new Error("阶跃编程模型目录暂不可用")
  return Object.fromEntries(list.map(m => {
    const efforts = Object.entries(m.thinkingLevelMap || {}).filter(([, value]) => value)
    return [m.id, {
      id: m.id, name: m.name, reasoning: m.reasoning, tool_call: true,
      limit: { context: m.contextWindow, output: m.maxTokens },
      modalities: { input: m.input, output: ["text"] },
      variants: Object.fromEntries(efforts.map(([name]) => [name, {}])),
    }]
  }))
}

function creditWindow(name, total, remaining, aside = false) {
  const amount = Math.max(0, total - remaining)
  return {
    name, amount, limit: total, unit: "credits", aside,
    used: total > 0 ? 100 * amount / total : 100,
    display: "剩余 " + remaining.toLocaleString("zh-CN") + " / " + total.toLocaleString("zh-CN") + " 积分",
  }
}

function expiration(grant) {
  return Number(grant.expireAt) > 0 ? Number(grant.expireAt) * 1000 : Infinity
}

export function quotaCard(grants, dashboard, options = {}, now = Date.now()) {
  const active = grants.filter(g => g.usableNow && expiration(g) > now)
    .sort((a, b) => expiration(a) - expiration(b))
  const total = active.reduce((sum, g) => sum + Number(g.creditTotal || 0), 0)
  const remaining = active.reduce((sum, g) => sum + Number(g.creditResidual || 0), 0)
  const gift = creditWindow("可用赠额", total, remaining)
  const earliest = active.find(g => Number(g.creditResidual) > 0)
  if (earliest && Number.isFinite(expiration(earliest))) {
    gift.runsOutAt = new Date(expiration(earliest)).toISOString()
    gift.runsOut = active.filter(g => expiration(g) === expiration(earliest))
      .reduce((sum, g) => sum + Number(g.creditResidual || 0), 0)
  }
  const windows = [gift]
  const credit = dashboard?.credit
  if (credit?.total > 0 && Number.isFinite(credit.remaining)) {
    const plan = creditWindow("月度套餐", credit.total, credit.remaining, true)
    if (credit.resetsAtMs > 0) plan.resetsAt = new Date(credit.resetsAtMs).toISOString()
    windows.push(plan)
  }
  if (options.showGrants !== false) {
    for (const g of active) {
      const detail = creditWindow(g.name || "活动", Number(g.creditTotal), Number(g.creditResidual || 0), true)
      if (Number.isFinite(expiration(g)) && Number(g.creditResidual) > 0) {
        detail.runsOutAt = new Date(expiration(g)).toISOString()
        detail.runsOut = Number(g.creditResidual)
      }
      windows.push(detail)
    }
  }
  return {
    plan: remaining > 0 ? "活动赠额" : "暂无可用赠额",
    balance: "赠额剩余 " + remaining.toLocaleString("zh-CN") + " 积分",
    until: gift.runsOutAt,
    windows,
  }
}

async function usage(getAuth, options) {
  const auth = await getAuth()
  const client = await sdk()
  verify(client, auth)
  const signal = AbortSignal.timeout(12000)
  const [campaign, plan] = await Promise.all([
    client.getStepCreditGrants({ signal }),
    client.getStepPlanUsage({ signal, days: 1 }).catch(() => null),
  ])
  verify(client, auth)
  if (campaign.status !== "ready") throw new Error("活动额度查询失败，请检查桌面端登录")
  return quotaCard(campaign.result.grants, plan?.dashboard, options)
}

export const StepCodePlugin = async (_input, options) => ({
  async config(cfg) {
    cfg.provider ??= {}
    cfg.provider[id] ??= { name: "Step Code", npm: "@ai-sdk/openai-compatible", api: baseURL, models: fallback }
  },
  auth: {
    provider: id,
    maxConcurrency: 4,
    methods: [
      method("使用桌面端账号"),
      method("浏览器登录 · 国内站", "step_plan"),
      method("浏览器登录 · 国际站", "step_plan_oversea"),
    ],
    async loader(getAuth) {
      const auth = await getAuth()
      if (!auth?.key) return {}
      const client = await sdk()
      return { baseURL, apiKey: "local", fetch: (input, init) => forward(client, auth, input, init) }
    },
    usage: getAuth => usage(getAuth, options),
  },
  provider: { id, models },
})
