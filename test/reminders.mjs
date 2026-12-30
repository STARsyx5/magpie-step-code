import assert from "node:assert/strict"
import { mkdtemp, readdir, rmdir, unlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { grantRing, quotaCard } from "../quota.mjs"
import { startReminders } from "../reminders.mjs"

const directory = await mkdtemp(join(tmpdir(), "step-code-notice-"))
const folder = join(directory, "step-code-reminders")
const now = Date.now()
const minute = 60_000
const first = now + 30 * minute
const second = now + 90 * minute
const account = { key: "示例账号" }
const grant = (at, left) => ({
  usableNow: true, expireAt: at / 1000, creditTotal: 5_000_000, creditResidual: left,
})
const gift = grantRing([
  grant(second, 800_000), grant(first, 500_000), grant(first, 750_000),
  grant(now - 1000, 1), grant(now + minute, 0), grant(0, 100),
])
assert.deepEqual(gift.expirations, [{ at: first, amount: 1.25 }, { at: second, amount: 0.8 }])
assert.equal(quotaCard({}, { gift }).windows[0].expirations, undefined)
const notices = []
const config = {
  directory, options: { reminderLead: 1, reminderUnit: "hours" },
  readAccount: async () => account,
  readGift: async () => gift,
  send: async (message, at) => notices.push({ message, at }),
}
try {
  assert.equal(startReminders({ ...config, options: { expiryReminder: false } }), undefined)
  const update = startReminders(config)
  await update({ key: "已退出账号" }, gift)
  assert.equal(notices.length, 0)
  const concurrent = startReminders(config)
  await Promise.all([update(account, gift), concurrent(account, gift)])
  assert.equal(notices.length, 1)
  assert.match(notices[0].message, /¥1\.25/)
  assert.equal(notices[0].at, first)

  // 模拟系统通知暂时失败及重启补发，已提醒的批次跳过。
  const offline = startReminders({ ...config, options: {}, send: async () => { throw new Error("通知关闭") } })
  await offline(account, gift)
  const restarted = startReminders({ ...config, options: {} })
  await restarted(account, gift)
  assert.deepEqual(notices.map(item => item.at), [first, second])

  // 真正等到提醒时间，再取最新余额。已耗尽的另一批跳过。
  const due = Date.now() + minute + 150
  let timeout
  try {
    const sent = new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("未触发定时提醒")), 2500)
      const watch = startReminders({
        ...config, options: { reminderLead: 1, reminderUnit: "minutes" },
        readGift: async () => grantRing([grant(due, 300_000), grant(due + 1, 0)]),
        send: async message => resolve(message),
      })
      watch(account, grantRing([grant(due, 700_000), grant(due + 1, 900_000)]))
    })
    assert.match(await sent, /¥0\.30/)
  } finally {
    clearTimeout(timeout)
  }
} finally {
  for (const file of await readdir(folder)) await unlink(join(folder, file))
  await rmdir(folder)
  await rmdir(directory)
}
console.log("分批到期、定时复查、关闭提醒、去重及失败补发验证通过")
