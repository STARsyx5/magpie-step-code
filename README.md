# <img src="page/icon.png" width="34" alt=""> Step Code

在喜鹊（magpie）中使用 Step Code 活动赠额和阶跃套餐。安装一次，在模型选择器里按额度来源切换。

| 在喜鹊中选择 | 模型示例 | 登录方式 | 提供的功能 |
| --- | --- | --- | --- |
| Step Code | `stepcode/step-5` | 连接本机账号或通过浏览器授权 | 桌面端模型、可用赠额、每笔到期时间、月度套餐余量 |
| Step Code · 阶跃套餐 | `stepfun-plan/step-5` | 阶跃套餐密钥 | 套餐模型、联网搜索、用量估算、加油包和账户余额 |

## 在 Windows 上安装

已在喜鹊 0.1.8045 和 Step Code 桌面端 1.1.3 上验证。先安装喜鹊和 [Step Code 桌面端](https://platform.stepfun.com/step-code)，并确认能在 PowerShell 运行 `magpie`。图标取自该版桌面端的 `resources/tray.ico`。

1. 将仓库克隆或解压到准备长期保留的目录。已有旧版独立插件时，先在喜鹊的插件列表里停用旧版，避免同名供应商冲突。
2. 在含有 `package.json` 的插件目录打开 PowerShell，执行以下命令。

```powershell
magpie plugin add (Get-Location).Path
magpie plugin login stepcode 1
```

3. 已登录 Step Code 时会连接本机账号。首次登录时按浏览器提示授权。也可用 `magpie plugin login stepcode 2` 登录国内站，或用 `magpie plugin login stepcode 3` 登录国际站。
4. 登录会安装本机扩展。打开 Step Code 桌面端并进入一个已有会话，让扩展加载。若桌面端已在运行，可从托盘完全退出后重新启动并打开会话。使用赠额期间请保持桌面端运行。
5. 在喜鹊中选择 `stepcode/step-5` 发起对话。以下命令可查看赠额和已启用的模型。

```powershell
magpie quota stepcode
magpie models
```

## 连接阶跃套餐

原插件的 `stepfun-plan` 供应商标识继续使用。已有该供应商登录记录时可直接选择套餐模型。首次使用时按提示输入套餐密钥和可选的显示名。

```powershell
magpie plugin login stepfun-plan
magpie quota stepfun-plan
```

阶跃联网搜索使用套餐密钥，按套餐规则计费。用量卡结合本机喜鹊账本和本周期已用积分估算剩余词元数，实际可用量随模型和缓存命中率变化。

## 额度与设置

在喜鹊中打开 **Step Code** 插件页，可以展开登录和查询命令、切换赠额明细、编辑套餐显示名、设置每次联网搜索默认返回的结果数（1 至 20 条，默认 8 条）。保存后刷新额度卡片。

赠额通道每次请求前检查活动状态、余额和到期时间。查不到赠额或赠额用完时，插件会暂停请求。要继续使用套餐，手动选择 `stepfun-plan/` 下的模型。平台负责最终结算，单次请求超出剩余额度或并发请求可能影响实际扣费。

## 本机连接与故障排查

- **找不到桌面端**　设置环境变量 `MAGPIE_STEPCODE_DIR` 指向含有 `StepCode.exe` 的安装目录，然后重启喜鹊。插件依赖桌面端自带的运行时，桌面端升级后可重新验证登录与对话。
- **能查额度但无法对话**　额度查询直接使用本机登录状态。对话还需要桌面端加载扩展。请确认桌面端正在运行并已打开一个会话。
- **切换了账号**　再次执行 `magpie plugin login stepcode 1`，将喜鹊连接到新的桌面账号。
- **更新或移除扩展**　完全退出桌面端后，将用户目录下的 `.stepcode/agent/extensions/magpie-stepcode.js` 移出扩展目录。更新时重新执行登录命令安装当前版本。停用时可用 `magpie plugin logout stepcode` 解除喜鹊的登录。

## 数据存放

Step Code 管理桌面端登录凭据。喜鹊使用账号指纹校验连接，并单独管理用户输入的套餐密钥。桌面扩展只监听 `127.0.0.1`，启动时随机生成端口和连接密钥，记录在用户目录的 `.stepcode/magpie-desktop.json`。本机登录文件、连接描述文件、用量账本和个人设置请保留在用户目录。

## 离线测试

在插件目录使用 Node.js 运行，测试数据均为示例。

```powershell
node test/stepcode.mjs
node test/usage.mjs
node test/token-stat.mjs
node test/retry.mjs
node test/search.mjs
```
