import assert from "node:assert/strict"
import { StepCodePlugin, StepFunPlanPlugin } from "../index.mjs"
import { quotaCard } from "../stepcode.mjs"

// 两个入口同时加载，使用同一份喜鹊配置。
const cfg = {}
const desktop = await StepCodePlugin({})
const plan = await StepFunPlanPlugin({})
await desktop.config(cfg)
await plan.config(cfg)
assert.equal(cfg.provider.stepcode.name, "Step Code")
assert.equal(desktop.auth.provider, "stepcode")
assert.equal(plan.auth.provider, "stepfun-plan")
assert.equal(plan.search.stepfun.auth, "stepfun-plan")
assert.ok(cfg.provider["stepfun-plan"].models["step-5"])

// 到期的赠额、尚未激活的赠额和月度套餐均不能计入可用赠额。
const now = Date.UTC(2030, 0, 1)
const soon = now / 1000 + 60
const grant = { usableNow: true, creditTotal: "100", creditResidual: "30", expireAt: soon }
const grants = [
  { ...grant, name: "长期", expireAt: 0 },
  { ...grant, name: "已过期", expireAt: now / 1000 },
  { ...grant, name: "未激活", usableNow: false },
  { ...grant, name: "赠额甲" },
  { ...grant, name: "赠额乙", creditResidual: "10" },
]
const dashboard = { credit: { total: 500, remaining: 200, resetsAtMs: now + 3600000 } }
const card = quotaCard(grants, dashboard, {}, now)
assert.deepEqual(card.windows.map(w => w.name), ["可用赠额", "月度套餐", "赠额甲", "赠额乙", "长期"])
assert.equal(card.windows[0].limit, 300)
assert.equal(card.windows[0].amount, 230)
assert.equal(card.windows[0].runsOut, 40)
assert.equal(card.until, new Date(soon * 1000).toISOString())
assert.equal(card.windows[1].amount, 300)
assert.deepEqual(quotaCard(grants, dashboard, { showGrants: false }, now).windows, card.windows.slice(0, 2))

const empty = quotaCard([{ ...grant, creditResidual: "0" }], dashboard, {}, now)
assert.equal(empty.plan, "暂无可用赠额")
assert.equal(empty.until, undefined)
assert.equal(quotaCard([], null, {}, now).windows[0].limit, 0)
console.log("双通道注册、赠额合计、到期时间和明细设置验证通过")
