import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import * as entry from "../index.mjs"
import { checkRewards, routeResponse } from "../stepcode.mjs"

assert.deepEqual(Object.keys(entry), ["StepCodePlugin"])
const cfg = {}
const desktop = { type: "api", key: "示例指纹", metadata: { desktopOnly: true, desktop: "示例指纹" } }
const plugin = await entry.StepCodePlugin({
  client: { auth: { lock: async (opts, read) => {
    assert.equal(opts.path.id, "stepfun-plan")
    return read(desktop)
  } } },
})
await plugin.config(cfg)
assert.deepEqual(Object.keys(cfg.provider), ["stepfun-plan"])
assert.equal(cfg.provider["stepfun-plan"].name, "Step Code")
assert.equal(plugin.auth.single, true)
assert.equal(plugin.auth.methods.length, 4)
assert.equal(plugin.search.stepfun.auth, plugin.auth.provider)
assert.equal(plugin.provider.id, plugin.auth.provider)
assert.ok(cfg.provider["stepfun-plan"].models["step-5"])

// 仅连接桌面端时，账号指纹不能用作联网搜索或套餐密钥。
const originalFetch = globalThis.fetch
let requests = 0
globalThis.fetch = async () => {
  requests++
  return Response.json({ quota: { credit_buckets: [
    { type: "gift", total: 15, remaining: 12 },
    { type: "subscription", total: 100, remaining: 80 },
  ] } })
}
try {
  await assert.rejects(plugin.search.stepfun.execute({ query: "示例" }, { getAuth: async () => desktop }), /未登录/)
  const loader = await plugin.auth.loader(async () => desktop)
  await assert.rejects(loader.fetch("https://api.stepfun.com/step_plan/v1/audio/speech"), /连接阶跃套餐/)
  assert.equal(requests, 0)

  const result = await plugin.auth.methods[3].authorize({ key: "example" })
  assert.equal(result.metadata.desktop, desktop.metadata.desktop)
  assert.equal(result.key, "example")
  assert.equal(result.metadata.desktopOnly, undefined)
  const card = await plugin.auth.usage(async () => ({ type: "api", key: "example" }))
  assert.equal(card.windows[0].limit, 0.0001)
  assert.deepEqual(card.windows.map(w => w.name), ["套餐", "赠额", "DeepSeek"])
  assert.equal(card.windows[2].limit, 0.000025)
  assert.equal(card.windows[2].amount, 0.000003)
  const hidden = await entry.StepCodePlugin({}, { showDeepSeek: false })
  const two = await hidden.auth.usage(async () => ({ type: "api", key: "example" }))
  assert.deepEqual(two.windows, card.windows.slice(0, 2))
  const paid = await plugin.auth.loader(async () => ({ type: "api", key: "example" }))
  await assert.rejects(paid.fetch("https://example.com/step_plan/v1/chat/completions"), /地址无效/)
} finally {
  globalThis.fetch = originalFetch
}

// 仅对桌面端尚未发送的请求使用已连接的套餐，避免重复扣费。
const failure = (status, message) => Response.json({ error: { message } }, { status })
const empty = failure(402, "当前没有可用赠额，已停止调用")
assert.equal(await routeResponse(empty, false), empty)
assert.equal(await routeResponse(empty, true), null)
assert.equal(await routeResponse(failure(400, "当前桌面端没有该模型，请刷新模型列表"), true), null)
for (const status of [400, 401, 402, 429, 500, 503]) {
  const response = failure(status, "上游异常")
  assert.equal(await routeResponse(response, true), response)
  assert.equal((await response.json()).error.message, "上游异常")
}
console.log("单一入口、登录合并、额度展示和请求路由验证通过")

// 使用模拟账号、活动和会话文件，离线验证两种领取入口。
function rewards(uid) {
  const account = { uid, profile: "step_plan", realNameStatus: 2 }
  const key = createHash("sha256").update("step_plan:" + uid).digest("hex")
  const offer = { status: 1, hasAvailableActivity: true, activities: [{ activityType: 1, state: 1 }] }
  const invite = {
    status: 1, canClaimInviteeReward: true, inviteeRewardStatus: 1,
    activityStartAt: "1", activityEndAt: String(Math.floor(Date.now() / 1000) + 3600),
  }
  const claims = []
  const client = {
    getStepAuthPath: () => "示例",
    getStepLoginStatePath: () => new URL(import.meta.url),
    readStepLoginCredential: () => account,
    getStepAccountProfile: async () => ({ status: "ready", account }),
    getStepCreditCampaigns: async () => ({ status: "ready", result: offer }),
    getStepInviteLink: async () => ({ status: "ready", result: invite }),
    claimStepCreditCampaign: async () => { claims.push("体验额度") },
    claimStepCampaignInvite: async () => { claims.push("新人礼") },
  }
  return { client, account, offer, invite, claims, check: link => checkRewards(client, key, link) }
}

const eligible = rewards("并发")
await Promise.all([eligible.check(), eligible.check()])
await eligible.check()
assert.deepEqual(eligible.claims, ["体验额度", "新人礼"])

// 桌面专属活动在离线时不可领。连接后立即复查，查询和领取使用同一客户端。
const holiday = rewards("节日活动")
holiday.invite.canClaimInviteeReward = false
const connection = { origin: "http://127.0.0.1" }
const clients = []
holiday.client.getStepCreditCampaigns = async ({ env }) => {
  clients.push(env?.STEP_CLIENT)
  const active = env?.STEP_CLIENT === "stepcode-desktop"
  return { status: "ready", result: {
    status: 1, hasAvailableActivity: active,
    activities: [{ activityType: 1, state: active ? 1 : 5 }],
  } }
}
holiday.client.claimStepCreditCampaign = async ({ env }) => { holiday.claims.push(env?.STEP_CLIENT) }
await holiday.check()
assert.deepEqual(holiday.claims, [])
await Promise.all([holiday.check(connection), holiday.check(connection)])
assert.deepEqual(clients, [undefined, "stepcode-desktop"])
assert.deepEqual(holiday.claims, ["stepcode-desktop"])

for (const state of [2, 3, 4, 5]) {
  const skipped = rewards("不可领取" + state)
  skipped.offer.activities[0].state = state
  skipped.invite.inviteeRewardStatus = state
  await skipped.check()
  assert.deepEqual(skipped.claims, [])
}
const expired = rewards("已结束")
expired.offer.hasAvailableActivity = false
expired.invite.activityEndAt = "2"
await expired.check()
assert.deepEqual(expired.claims, [])

const unverified = rewards("待实名")
unverified.offer.activities[0].state = 4
unverified.account.realNameStatus = 1
await unverified.check()
assert.deepEqual(unverified.claims, [])

const switched = rewards("切换账号")
switched.client.readStepLoginCredential = () => ({ ...switched.account, uid: "其他账号" })
await switched.check()
assert.deepEqual(switched.claims, [])

const unavailable = rewards("部分失败")
unavailable.client.getStepCreditCampaigns = async () => { throw new Error("暂时离线") }
await unavailable.check()
assert.deepEqual(unavailable.claims, ["新人礼"])

const limited = rewards("限流")
let attempts = 0
limited.client.claimStepCreditCampaign = async () => {
  attempts++
  return { status: "ready", result: { status: 5, retryAfter: "600" } }
}
const originalNow = Date.now
try {
  await limited.check()
  await limited.check(connection)
  assert.equal(attempts, 1)
  Date.now = () => originalNow() + 360_000
  await limited.check()
  assert.equal(attempts, 1)
  assert.deepEqual(limited.claims, [])
  Date.now = () => originalNow() + 660_000
  await limited.check()
  assert.equal(attempts, 2)
} finally {
  Date.now = originalNow
}
console.log("福利领取、资格判断、账号校验、并发去重和限流验证通过")
