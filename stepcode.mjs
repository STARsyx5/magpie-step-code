import { grantRing, ring } from "./quota.mjs"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"

// 在喜鹊中加载本机安装的桌面运行库，避免修改其他插件共用的进程环境。
function runtimeEnv() {
  return { ...process.env, STEP_CLIENT: "stepcode-desktop", STEP_API_KEY: undefined }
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

function fingerprint(credential) {
  if (!credential?.uid || !["step_plan", "step_plan_oversea"].includes(credential.profile)) return
  return createHash("sha256").update(credential.profile + ":" + credential.uid).digest("hex")
}

function accountKey(client) {
  return fingerprint(client.readStepLoginCredential(client.getStepAuthPath()))
}

function credentialFor(client, key) {
  const credential = client.readStepLoginCredential(client.getStepAuthPath())
  if (!key || fingerprint(credential) !== key) throw new Error("账号已退出或切换，请重新登录插件")
  return credential
}

const rewardChecks = new Map()
const rewardInterval = 5 * 60_000

function retryTime(value) {
  const delay = Number(value)
  if (!Number.isFinite(delay) || delay <= 0) return 0
  // 兼容按秒给出的等待时长和绝对时间戳。
  if (delay >= 1e12) return delay
  if (delay >= 1e9) return delay * 1000
  return Date.now() + delay * 1000
}

// 活动查询和领取需要使用同一个客户端环境，桌面专属活动才会返回正确的资格。
async function claimRewards(client, key) {
  const signal = AbortSignal.timeout(3500)
  const options = { signal, env: runtimeEnv() }
  const [campaigns, invitation] = await Promise.allSettled([
    client.getStepCreditCampaigns?.(options),
    client.getStepInviteLink?.(options),
  ])
  const offer = campaigns.value?.status === "ready" ? campaigns.value.result : undefined
  const invite = invitation.value?.status === "ready" ? invitation.value.result : undefined
  const canClaimOffer = offer?.status === 1 && offer.hasAvailableActivity === true &&
    offer.activities?.some(item => item.activityType === 1 && item.state === 1)
  const now = Date.now() / 1000
  const canClaimInvite = invite?.status === 1 && invite.canClaimInviteeReward === true &&
    invite.inviteeRewardStatus === 1 && Number(invite.activityStartAt) <= now && now < Number(invite.activityEndAt)
  if (!canClaimOffer && !canClaimInvite) return

  // 活动会话与模型登录由桌面端分别保存，提交前核对两边的账号。
  const session = client.getStepLoginStatePath()
  const modified = statSync(session).mtimeMs
  const profile = await client.getStepAccountProfile(options)
  if (profile.status !== "ready" || fingerprint(profile.account) !== key) return
  function verifySession() {
    signal.throwIfAborted()
    credentialFor(client, key)
    if (statSync(session).mtimeMs !== modified) throw new Error("活动会话已变更")
  }
  // 桌面端可能在请求中途刷新或切换会话，实际发送时再核对一次。
  function guardedFetch(url, init) {
    verifySession()
    return fetch(url, init)
  }
  const claims = []
  if (canClaimOffer) claims.push(client.claimStepCreditCampaign)
  if (canClaimInvite && profile.account.realNameStatus === 2) claims.push(client.claimStepCampaignInvite)
  for (const claim of claims) {
    if (typeof claim !== "function") continue
    verifySession()
    const response = await claim.call(client, { ...options, fetch: guardedFetch })
    if (response?.result?.status === 5) {
      const check = rewardChecks.get(key)
      check.next = Math.max(check.next, retryTime(response.result.retryAfter))
      break
    }
  }
}

export async function checkRewards(client, key) {
  const previous = rewardChecks.get(key)
  if (previous && Date.now() < previous.next) return previous.pending
  // 并发的额度查询和对话共用一次检查。活动接口故障时仍可使用已有额度。
  const pending = claimRewards(client, key).catch(() => {})
  rewardChecks.set(key, { next: Date.now() + rewardInterval, pending })
  return pending
}

// 后台检查独立于赠额到期提醒。每次重新读取绑定，退出喜鹊时定时器随进程结束。
export function startRewardChecks(readAccount) {
  async function refresh() {
    let delay = rewardInterval
    try {
      const key = (await readAccount())?.metadata?.desktop
      if (!key) return
      const client = await sdk()
      credentialFor(client, key)
      await checkRewards(client, key)
      // 前台刚查过时只等剩余时间，避免跳过下一轮检查。
      delay = Math.max(1000, Math.min(rewardInterval, rewardChecks.get(key).next - Date.now()))
    } catch { /* 下次检查时重试 */ }
    finally { setTimeout(refresh, delay).unref() }
  }
  setTimeout(refresh, 10000).unref()
}

async function signedIn(client) {
  const key = accountKey(client)
  if (!key) throw new Error("请在浏览器中登录阶跃套餐账号")
  const authPath = client.getStepAuthPath()
  const state = await client.getStepLoginStatus({ authPath, env: runtimeEnv() })
  if (state.validity !== "valid" || accountKey(client) !== key) throw new Error("账号验证失败，请检查网络或重新授权")
  await checkRewards(client, key)
  credentialFor(client, key)
  // 喜鹊只保存账号指纹，登录凭据由阶跃编程管理。
  return { type: "success", key, metadata: { email: "Step Code 账号" } }
}

async function browser(client, profile, signal) {
  const controller = new AbortController()
  const lifetime = AbortSignal.any([controller.signal, AbortSignal.timeout(600000), ...(signal ? [signal] : [])])
  const { promise: url, resolve, reject } = Promise.withResolvers()
  const login = client.loginStepInBrowser({
    authPath: client.getStepAuthPath(), profile, signal: lifetime, onAuthUrl: resolve, env: runtimeEnv(),
  })
  login.catch(() => reject(new Error("浏览器登录失败，请重新发起授权")))
  return {
    url: await url, method: "auto",
    instructions: "请在阶跃星辰官方页面确认登录。授权与本机 Step Code 共享，完成后可关闭浏览器。",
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
        url: "", method: "auto", instructions: "正在连接本机 Step Code 账号。",
        callback: () => signedIn(client),
      }
    },
  }
}

function failure(status, message) {
  return Response.json({ error: { message } }, { status })
}

export async function forwardChat(key, body, signal, hasPlan) {
  signal.throwIfAborted()
  if (!Array.isArray(body?.messages) || typeof body.model !== "string") return failure(400, "缺少消息或模型")
  const client = await sdk()
  credentialFor(client, key)
  await checkRewards(client, key)
  signal.throwIfAborted()
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(12000)])
  const gift = await desktopGift(key, timeout)
  signal.throwIfAborted()
  if (!gift) return failure(503, "暂时查不到赠额，请检查 Step Code 登录")

  // 只在发送前确定没有赠额或模型时才使用已绑定的套餐，避免重复扣费。
  if (gift.limit <= gift.amount) return hasPlan ? null : failure(402, "当前没有可用赠额，已停止调用")
  const credential = credentialFor(client, key)
  const runtime = await catalog(client, credential)
  signal.throwIfAborted()
  credentialFor(client, key)
  const model = runtime.getModel("step", body.model)
  if (!model) return hasPlan ? null : failure(400, "当前账号没有该模型，请刷新模型列表")

  // 由本机运行库解析登录与模型地址。直接返回原始响应，保留流式工具调用和用量。
  const env = runtimeEnv()
  const prepared = await runtime.prepareRequest(model, { signal, env })
  const endpoint = new URL(prepared.model.baseUrl)
  const origin = credential.profile === "step_plan" ? "https://api.stepfun.com" : "https://api.stepfun.ai"
  if (endpoint.origin !== origin || endpoint.pathname.replace(/\/$/, "") !== "/step_plan/v1") {
    throw new Error("Step Code 模型地址无效")
  }
  signal.throwIfAborted()
  if (!credential.access || credentialFor(client, key).access !== credential.access ||
      prepared.options.apiKey !== credential.access) throw new Error("登录已变更，请重新连接")
  const identity = client.resolveStepClientIdentity(env)
  const headers = new Headers(prepared.options.headers)
  headers.set("authorization", "Bearer " + prepared.options.apiKey)
  headers.set("content-type", "application/json")
  headers.set("x-step-client", identity.name)
  headers.set("x-step-client-version", identity.version)
  return fetch(origin + "/step_plan/v1/chat/completions", {
    method: "POST", redirect: "error", headers, body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(1800000)]),
  })
}

export async function desktopGift(key, signal = AbortSignal.timeout(12000)) {
  const client = await sdk()
  credentialFor(client, key)
  const campaign = await client.getStepCreditGrants({ signal, env: runtimeEnv() })
  credentialFor(client, key)
  if (campaign?.status === "ready" && Array.isArray(campaign.result?.grants)) {
    return grantRing(campaign.result.grants)
  }
}

export async function desktopUsage(key) {
  const client = await sdk()
  credentialFor(client, key)
  await checkRewards(client, key)
  credentialFor(client, key)
  const signal = AbortSignal.timeout(12000)
  const [gift, plan] = await Promise.all([
    desktopGift(key, signal).catch(() => null),
    client.getStepPlanUsage({ signal, days: 1, env: runtimeEnv() }).catch(() => null),
  ])
  credentialFor(client, key)
  const result = {}
  const credit = plan?.dashboard?.credit
  result.deepSeekPool = plan?.dashboard?.modelPoolRateLimits?.find(pool => pool.poolKey === "deepseek")
  if (Number(credit?.total) > 0 && Number.isFinite(Number(credit.remaining))) {
    result.subscription = ring("套餐", Number(credit.total), Number(credit.remaining))
    if (credit.resetsAtMs > 0) result.subscription.resetsAt = new Date(credit.resetsAtMs).toISOString()
  }
  if (gift) {
    result.gift = gift
  } else {
    result.error = "赠额查询失败，请检查 Step Code 登录"
  }
  return result
}

async function loadRuntime(client, credential) {
  const profile = client.resolveStepLoginProfiles().find(p => p.id === credential.profile)
  const runtime = await client.ModelRuntime.create({
    credentials: client.AuthStorage.inMemory({ step: credential }), modelsPath: null, includeDefaultBuiltins: false,
  })
  runtime.registerProvider("step", client.createStepProviderConfig({ apiBaseUrl: profile.baseUrl, env: runtimeEnv() }))
  await runtime.refresh({ providers: ["step"], signal: AbortSignal.timeout(10000) })
  if (!runtime.getModels().some(m => m.provider === "step")) throw new Error("阶跃编程模型目录暂不可用")
  return runtime
}

let cache
function catalog(client, credential) {
  if (cache && cache.access === credential.access && cache.profile === credential.profile && cache.until > Date.now()) {
    return cache.pending
  }
  const pending = loadRuntime(client, credential)
  cache = { access: credential.access, profile: credential.profile, until: Date.now() + 120000, pending }
  pending.catch(() => { if (cache?.pending === pending) cache = undefined })
  return pending
}

export async function desktopModels(key) {
  const client = await sdk()
  const runtime = await catalog(client, credentialFor(client, key))
  credentialFor(client, key)
  const list = runtime.getModels().filter(m => m.provider === "step")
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

export const desktopMethods = [
  method("使用本机账号或浏览器登录"),
  method("浏览器登录 · 国内站", "step_plan"),
  method("浏览器登录 · 国际站", "step_plan_oversea"),
]
