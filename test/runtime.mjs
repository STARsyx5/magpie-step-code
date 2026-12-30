import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { StepCodePlugin } from "../index.mjs"

// 模拟安装目录，整个流程没有桌面进程、扩展、端口或真实凭据。
const directory = await mkdtemp(join(tmpdir(), "step-code-test-"))
const bundle = join(directory, "resources/server/node_modules/@step-harness/web/dist/bundle")
const originalDir = process.env.MAGPIE_STEPCODE_DIR
const originalFetch = globalThis.fetch
const originalTimer = globalThis.setTimeout
const originalClient = process.env.STEP_CLIENT
const originalNow = Date.now
try {
  await mkdir(bundle, { recursive: true })
  const file = join(bundle, "index.js")
  await writeFile(file, `
exports.state = { balance: 10, checks: 0, access: "example", uid: "example-account" }
exports.getStepAuthPath = () => "示例"
exports.readStepLoginCredential = () => ({ ...exports.state, profile: "step_plan" })
exports.getStepLoginStatus = async () => ({ validity: "valid" })
exports.loginStepInBrowser = async input => input.onAuthUrl("https://example.com/login")
exports.getStepCreditCampaigns = async () => { exports.state.checks++ }
exports.getStepCreditGrants = async () => ({
  status: exports.state.unavailable ? "error" : "ready",
  result: { grants: [{ usableNow: true, creditTotal: 10, creditResidual: exports.state.balance }] },
})
exports.resolveStepLoginProfiles = () => [{ id: "step_plan", baseUrl: "https://api.stepfun.com/step_plan" }]
exports.resolveStepClientIdentity = env => ({ name: env.STEP_CLIENT, version: "1.0" })
exports.AuthStorage = { inMemory: input => input }
exports.createStepProviderConfig = input => input
exports.ModelRuntime = {
  create: async ({ credentials }) => ({
    registerProvider() {},
    async refresh() {},
    getModels: () => [{ provider: "step", id: "step-5" }],
    getModel: (_, id) => id === "step-5" && { id },
    async prepareRequest() {
      if (exports.state.switch) exports.state.uid = "another-account"
      return {
        model: { baseUrl: exports.state.url ?? "https://api.stepfun.com/step_plan/v1" },
        options: { apiKey: credentials.step.access },
      }
    },
  }),
}
`)
  process.env.MAGPIE_STEPCODE_DIR = directory
  const { state } = await import(pathToFileURL(file).href)
  const timers = []
  const now = Date.now()
  Date.now = () => now
  globalThis.setTimeout = (callback, delay) => {
    timers.push({ callback, delay })
    return { unref() {} }
  }
  let auth
  const plugin = await StepCodePlugin({
    directory, client: { auth: { lock: async (_, read) => read(auth) } },
  }, { expiryReminder: false })
  const login = await plugin.auth.methods[1].authorize()
  assert.equal(login.url, "https://example.com/login")
  auth = await login.callback()
  assert.equal(auth.type, "success")
  assert.equal(auth.metadata.desktopOnly, true)
  assert.equal(state.checks, 1)
  assert.equal(timers[0].delay, 10000)
  Date.now = () => now + 10000
  await timers.shift().callback()
  assert.equal(state.checks, 1)
  assert.equal(timers[0].delay, 290000)
  Date.now = () => now + 300000
  await timers.shift().callback()
  assert.equal(state.checks, 2)
  assert.equal(timers[0].delay, 300000)
  globalThis.setTimeout = originalTimer

  const loader = await plugin.auth.loader(async () => auth)
  const merged = await plugin.auth.loader(async () => ({
    ...auth, type: "api", key: "example-plan", metadata: { desktop: auth.metadata.desktop },
  }))
  const endpoint = loader.baseURL + "/chat/completions"
  const body = { model: "step-5", stream: true, messages: [{ role: "user", content: "示例" }] }
  const chat = (target, model = body.model, signal) => target.fetch(endpoint, {
    method: "POST", body: JSON.stringify({ ...body, model }), signal,
  })
  const calls = []
  let status = 200
  globalThis.fetch = async (url, init) => {
    assert.equal(url, endpoint)
    calls.push({ headers: new Headers(init.headers), body: JSON.parse(init.body) })
    return new Response("data: [DONE]\n\n", { status })
  }
  assert.equal(await (await chat(loader)).text(), "data: [DONE]\n\n")
  assert.deepEqual(calls[0].body, body)
  assert.equal(calls[0].headers.get("authorization"), "Bearer example")
  assert.equal(calls[0].headers.get("x-step-client"), "stepcode-desktop")
  assert.equal(process.env.STEP_CLIENT, originalClient)

  for (status of [400, 401, 402, 429, 500, 503]) {
    const count = calls.length
    assert.equal((await chat(merged)).status, status)
    assert.equal(calls.length, count + 1)
  }
  status = 200
  calls.length = 0
  state.unavailable = true
  assert.equal((await chat(merged)).status, 503)
  state.unavailable = false
  state.balance = 0
  assert.equal((await chat(loader)).status, 402)
  assert.equal(calls.length, 0)
  await chat(merged)
  state.balance = 10
  await chat(merged, "其他模型")
  assert.deepEqual(calls.map(call => call.headers.get("authorization")), ["example-plan", "example-plan"])

  await assert.rejects(chat(merged, body.model, AbortSignal.abort()), { name: "AbortError" })
  state.url = "https://example.com/step_plan/v1"
  await assert.rejects(chat(merged), /地址无效/)
  delete state.url
  state.switch = true
  await assert.rejects(chat(merged), /切换/)
  assert.equal(calls.length, 2)
  console.log("网页授权、后台检查、独立对话、套餐回退、取消和账号切换验证通过")
} finally {
  Date.now = originalNow
  globalThis.setTimeout = originalTimer
  globalThis.fetch = originalFetch
  if (originalDir === undefined) delete process.env.MAGPIE_STEPCODE_DIR
  else process.env.MAGPIE_STEPCODE_DIR = originalDir
  await rm(directory, { recursive: true, force: true })
}
