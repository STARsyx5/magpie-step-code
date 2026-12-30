const fields = document.getElementById("fields")
const alias = document.getElementById("alias")
const count = document.getElementById("count")
const deepSeek = document.getElementById("deepseek")
const reminder = document.getElementById("reminder")
const lead = document.getElementById("lead")
const unit = document.getElementById("unit")
const save = document.getElementById("save")
const statusLine = document.getElementById("status")
const bridge = window.magpie

function setBusy(busy) {
  for (const group of fields.querySelectorAll("fieldset")) group.disabled = busy
}

function toggleTime() {
  lead.disabled = unit.disabled = !reminder.checked
}

function show(options) {
  alias.value = options.displayName || ""
  count.value = options.maxResults ?? 8
  deepSeek.checked = options.showDeepSeek !== false
  reminder.checked = options.expiryReminder !== false
  lead.value = options.reminderLead ?? 24
  unit.value = options.reminderUnit || "hours"
  toggleTime()
}

async function load() {
  try {
    await bridge.ready
    show(await bridge.options.get() || {})
    setBusy(false)
  } catch {
    statusLine.textContent = "无法读取设置，请在喜鹊中重新打开此页。"
  }
}

fields.addEventListener("input", () => {
  toggleTime()
  save.disabled = false
  statusLine.textContent = ""
})

save.addEventListener("click", async () => {
  if (!count.reportValidity() || !lead.reportValidity()) return
  save.disabled = true
  setBusy(true)
  statusLine.textContent = "保存中…"
  try {
    const options = { ...await bridge.options.get() }
    delete options.showGrants
    options.maxResults = count.valueAsNumber
    options.showDeepSeek = deepSeek.checked
    options.expiryReminder = reminder.checked
    if (Number.isSafeInteger(lead.valueAsNumber) && lead.valueAsNumber > 0) {
      options.reminderLead = lead.valueAsNumber
      options.reminderUnit = unit.value
    }
    if (alias.value.trim()) options.displayName = alias.value.trim()
    else delete options.displayName
    const saved = await bridge.options.set(options)
    show(saved || options)
    statusLine.textContent = "设置已保存。"
  } catch {
    statusLine.textContent = "保存失败，请稍后重试。"
    save.disabled = false
  } finally {
    setBusy(false)
  }
})

load()
