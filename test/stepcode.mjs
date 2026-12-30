import assert from "node:assert/strict"
import * as entry from "../index.mjs"
import { routeResponse } from "../stepcode.mjs"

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
  assert.equal(card.windows.length, 2)
  assert.deepEqual(card.windows.map(w => w.name), ["套餐", "赠额"])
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
