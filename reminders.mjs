import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, readdir, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { currency } from "./quota.mjs"

const run = promisify(execFile)
const minute = 60_000
const units = { minutes: minute, hours: 60 * minute, days: 1440 * minute }
const localTime = new Intl.DateTimeFormat("zh-CN", {
  month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
})

// 使用喜鹊已注册的通知标识。正文通过环境变量传入，作为纯文本插入通知模板。
const toast = `
$ErrorActionPreference = 'Stop'
$manager = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]
$type = [Windows.UI.Notifications.ToastTemplateType, Windows.UI.Notifications, ContentType=WindowsRuntime]
$xml = $manager::GetTemplateContent($type::ToastText02)
$lines = $xml.GetElementsByTagName('text')
$null = $lines.Item(0).AppendChild($xml.CreateTextNode($env:STEP_NOTICE_TITLE))
$null = $lines.Item(1).AppendChild($xml.CreateTextNode($env:STEP_NOTICE_BODY))
$notice = [Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType=WindowsRuntime]::new($xml)
$notice.ExpirationTime = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$env:STEP_NOTICE_END)
$notifier = $manager::CreateToastNotifier('magpie')
if ($notifier.Setting -ne 'Enabled') { throw 'NotificationsDisabled' }
$notifier.Show($notice)
`

async function notify(message, at) {
  const shell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  await run(shell, ["-NoProfile", "-NonInteractive", "-Command", toast], {
    windowsHide: true, timeout: 10000,
    env: { ...process.env, STEP_NOTICE_TITLE: "Step Code · 赠额即将到期", STEP_NOTICE_BODY: message, STEP_NOTICE_END: String(at) },
  })
}

async function sendOnce(directory, key, batch, send) {
  const folder = join(directory, "step-code-reminders")
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const id = createHash("sha256").update(key).digest("hex")
  const file = join(folder, batch.at + "-" + id)
  try {
    // 喜鹊界面和命令行可能同时刷新，用独占创建避免重复通知。
    await writeFile(file, "", { flag: "wx", mode: 0o600 })
  } catch (error) {
    if (error.code === "EEXIST") return
    throw error
  }
  try {
    const amount = batch.amount < 0.005 ? "不足 ¥0.01" : currency.format(batch.amount)
    await send(`剩余赠额 ${amount} 将于 ${localTime.format(batch.at)} 到期。`, batch.at)
  } catch (error) {
    await unlink(file)
    throw error
  }
}

function accountKey(auth) {
  return auth?.metadata?.desktop || auth?.key
}

export function startReminders({ directory, options, readAccount, readGift, send = notify }) {
  if (!directory || options.expiryReminder === false) return
  if (process.platform !== "win32" && send === notify) return
  const value = options.reminderLead
  const duration = units[options.reminderUnit]
  const lead = Number.isSafeInteger(value) && value > 0 && Number.isFinite(duration) ? value * duration : units.days
  let timer
  let next = Infinity

  function schedule(at) {
    if (at >= next) return
    clearTimeout(timer)
    next = at
    timer = setTimeout(refresh, Math.max(0, at - Date.now()))
    timer.unref()
  }

  async function update(auth, gift) {
    const key = accountKey(auth)
    if (!key) return
    for (const batch of gift?.expirations ?? []) {
      if (batch.at <= Date.now()) continue
      if (batch.at - lead > Date.now()) {
        schedule(batch.at - lead)
        break
      }
      if (accountKey(await readAccount()) !== key) return
      await sendOnce(directory, key, batch, send)
    }
  }

  // 到提醒时间重新查余额。定期发现新增赠额，休眠或重启后补发仍有效的提醒。
  async function refresh() {
    next = Infinity
    try {
      const auth = await readAccount()
      if (accountKey(auth)) await update(auth, await readGift(auth))
      schedule(Date.now() + 30 * minute)
    } catch {
      schedule(Date.now() + minute)
    }
  }

  const folder = join(directory, "step-code-reminders")
  readdir(folder).then(files => Promise.allSettled(files.map(file => {
    const match = /^(\d+)-[a-f0-9]{64}$/.exec(file)
    if (match && Number(match[1]) <= Date.now()) return unlink(join(folder, file))
  }))).catch(() => {})
  schedule(Date.now() + 10_000)
  return (auth, gift) => update(auth, gift).catch(() => schedule(Date.now() + minute))
}
