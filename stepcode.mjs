import { grantRing, ring } from "./quota.mjs"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { constants, existsSync, readFileSync, statSync } from "node:fs"
import { copyFile, mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"

const offline = "请启动 Step Code 桌面端，打开一个已有会话以加载本机扩展"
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

function verify(client, auth) {
  if (!auth?.key || auth.key !== accountKey(client)) throw new Error("桌面账号已退出或切换，请重新登录插件")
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
async function claimRewards(client, key, online) {
  const signal = AbortSignal.timeout(3500)
  const options = online ? { signal, env: { ...process.env, STEP_CLIENT: "stepcode-desktop" } } : { signal }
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
    verify(client, { key })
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
      check.limited = true
      check.next = Math.max(check.next, retryTime(response.result.retryAfter))
      break
    }
  }
}

export async function checkRewards(client, key, connection) {
  const online = Boolean(connection ?? await desktopLink(client).catch(() => null))
  const previous = rewardChecks.get(key)
  // 刚启动桌面端时重新检查此前离线查不到的福利，仍遵守平台限流时间。
  if (previous && Date.now() < previous.next) {
    if (!online || previous.online || previous.limited) return previous.pending
    await previous.pending
    if (previous.limited || rewardChecks.get(key) !== previous) return rewardChecks.get(key).pending
  }
  // 并发的额度查询和对话共用一次检查。活动接口故障时仍可使用已有额度。
  const pending = claimRewards(client, key, online).catch(() => {})
  rewardChecks.set(key, { next: Date.now() + rewardInterval, pending, online })
  return pending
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
  await checkRewards(client, key)
  verify(client, { key })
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

// 仅在桌面端明确告知请求尚未发出时，才可交给已连接的套餐。
export async function routeResponse(response, hasPlan) {
  if (!hasPlan || ![400, 402].includes(response.status)) return response
  const message = (await response.clone().json().catch(() => null))?.error?.message
  const unavailable = response.status === 402 && message === "当前没有可用赠额，已停止调用"
  const missing = response.status === 400 && message === "当前桌面端没有该模型，请刷新模型列表"
  if (!unavailable && !missing) return response
  await response.body?.cancel()
  return null
}

async function desktopLink(client, signal) {
  try {
    const link = JSON.parse(readFileSync(join(dirname(client.getStepAuthPath()), "magpie-desktop.json"), "utf8"))
    if (!Number.isInteger(link.port) || !link.id || !link.secret) throw new Error(offline)
    const origin = "http://127.0.0.1:" + link.port
    const timeout = AbortSignal.timeout(2000)
    const status = await fetch(origin + "/status", {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: "error",
    })
    if (!status.ok || await status.text() !== link.id) throw new Error(offline)
    return { origin, secret: link.secret }
  } catch {
    signal?.throwIfAborted()
    throw new Error(offline)
  }
}

export async function forwardChat(key, body, signal, hasPlan) {
  const client = await sdk()
  const auth = { key }
  verify(client, auth)
  const link = await desktopLink(client, signal)
  await checkRewards(client, key, link)
  signal.throwIfAborted()
  verify(client, auth)
  const response = await fetch(link.origin + "/chat/completions", {
    method: "POST", signal, redirect: "error",
    headers: { "content-type": "application/json", authorization: "Bearer " + link.secret, "x-account": auth.key },
    body: JSON.stringify(body),
  })
  return routeResponse(response, hasPlan)
}

export async function desktopGift(key, signal = AbortSignal.timeout(12000)) {
  const client = await sdk()
  verify(client, { key })
  const campaign = await client.getStepCreditGrants({ signal })
  verify(client, { key })
  if (campaign?.status === "ready" && Array.isArray(campaign.result?.grants)) {
    return grantRing(campaign.result.grants)
  }
}

export async function desktopUsage(key) {
  const client = await sdk()
  verify(client, { key })
  await checkRewards(client, key)
  verify(client, { key })
  const signal = AbortSignal.timeout(12000)
  const [gift, plan] = await Promise.all([
    desktopGift(key, signal).catch(() => null),
    client.getStepPlanUsage({ signal, days: 1 }).catch(() => null),
  ])
  verify(client, { key })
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
    result.error = "赠额查询失败，请检查桌面端登录"
  }
  return result
}

export async function desktopModels(key) {
  const client = await sdk()
  verify(client, { key })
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

export const desktopMethods = [
  method("使用桌面端账号"),
  method("浏览器登录 · 国内站", "step_plan"),
  method("浏览器登录 · 国际站", "step_plan_oversea"),
]
