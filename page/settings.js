const fields = document.getElementById("fields")
const grants = document.getElementById("grants")
const alias = document.getElementById("alias")
const count = document.getElementById("count")
const save = document.getElementById("save")
const statusLine = document.getElementById("status")
const bridge = window.magpie

function show(options) {
  grants.checked = options.showGrants !== false
  alias.value = options.displayName || ""
  count.value = options.maxResults ?? 8
}

async function load() {
  try {
    await bridge.ready
    show(await bridge.options.get() || {})
    fields.disabled = false
  } catch {
    statusLine.textContent = "无法读取设置，请在喜鹊中重新打开此页。"
  }
}

fields.addEventListener("input", () => {
  save.disabled = false
  statusLine.textContent = ""
})

save.addEventListener("click", async () => {
  if (!count.reportValidity()) return
  save.disabled = true
  fields.disabled = true
  statusLine.textContent = "保存中…"
  try {
    const options = { ...await bridge.options.get() }
    options.showGrants = grants.checked
    options.maxResults = count.valueAsNumber
    if (alias.value.trim()) options.displayName = alias.value.trim()
    else delete options.displayName
    const saved = await bridge.options.set(options)
    show(saved || options)
    statusLine.textContent = "已保存，刷新额度卡片即可查看。"
  } catch {
    statusLine.textContent = "保存失败，请稍后重试。"
    save.disabled = false
  } finally {
    fields.disabled = false
  }
})

load()
