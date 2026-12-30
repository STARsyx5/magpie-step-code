import { quotaCard } from "./quota.mjs"
import { createPlan, _internal } from "./plan.mjs"
import { desktopGift, desktopMethods, desktopModels, desktopUsage, forwardChat, startRewardChecks } from "./stepcode.mjs"
import { startReminders } from "./reminders.mjs"

const { PROVIDER, BASE, DEFAULT_MODELS } = _internal

// 兼容原套餐登录。仅连接桌面端时，喜鹊保存的 key 是账号指纹。
function planAccount(auth) {
  if (!auth?.key || auth.metadata?.desktopOnly) return undefined
  return auth
}

async function storedAccount(input, context) {
  const client = input?.client?.auth
  if (!client?.lock) {
    if (context?.account) return context.account
    throw new Error("请更新喜鹊以支持合并登录")
  }
  let loaded = false
  const stored = await client.lock({ path: { id: PROVIDER } }, account => {
    loaded = true
    return account
  })
  if (!loaded) throw new Error("请更新喜鹊以支持合并登录")
  return stored
}

function connectDesktop(method, input) {
  return {
    ...method,
    async authorize(inputs, context) {
      const login = await method.authorize(inputs, context)
      if (!login.callback) return login
      return {
        ...login,
        async callback(...args) {
          const result = await login.callback(...args)
          if (result.type !== "success") return result
          const plan = planAccount(await storedAccount(input, context))
          return {
            type: "success",
            key: plan?.key ?? result.key,
            metadata: {
              ...(plan?.metadata ?? result.metadata),
              desktop: result.key,
              desktopOnly: !plan,
            },
          }
        },
      }
    },
  }
}

function connectPlan(method, input) {
  return {
    ...method,
    async authorize(inputs, context) {
      const result = await method.authorize(inputs, context)
      if (result.type !== "success") return result
      const current = await storedAccount(input, context)
      const desktop = current?.metadata?.desktop
      if (desktop) result.metadata.desktop = desktop
      return result
    },
  }
}

export const StepCodePlugin = async (input, options = {}) => {
  const plan = await createPlan(input, options)
  const search = plan.search.stepfun
  const showDeepSeek = options.showDeepSeek !== false
  if (input?.directory && input.client?.auth?.lock) startRewardChecks(() => storedAccount(input))
  const remind = startReminders({
    directory: input?.directory,
    options,
    readAccount: () => storedAccount(input),
    async readGift(auth) {
      if (auth.metadata?.desktop) {
        const gift = await desktopGift(auth.metadata.desktop)
        if (!gift) throw new Error("暂时无法查询赠额")
        return gift
      }
      const card = await plan.auth.usage(async () => planAccount(auth), AbortSignal.timeout(12000))
      if (card.error && !card.exhausted) throw new Error("暂时无法查询套餐")
      return card.windows.find(window => window.name === "赠额")
    },
  })
  return {
    async config(cfg) {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] = {
        ...cfg.provider[PROVIDER],
        name: "Step Code", npm: "@ai-sdk/openai-compatible", api: BASE, models: DEFAULT_MODELS,
      }
    },
    auth: {
      provider: PROVIDER,
      single: true,
      methods: [
        ...desktopMethods.map(method => connectDesktop(method, input)),
        connectPlan(plan.auth.methods[0], input),
      ],
      async loader(getAuth) {
        const auth = await getAuth()
        const account = planAccount(auth)
        const desktop = auth?.metadata?.desktop
        const paid = await plan.auth.loader(async () => account)
        if (!desktop) return paid
        return {
          baseURL: BASE,
          apiKey: "local",
          async fetch(url, init) {
            const request = new Request(url instanceof Request ? url.clone() : url, init)
            const path = new URL(request.url).pathname
            if (request.method === "POST" && path.endsWith("/chat/completions")) {
              const response = await forwardChat(desktop, await request.json(), request.signal, !!account)
              if (response) return response
            }
            if (!account) throw new Error("此请求需要连接阶跃套餐，请运行 magpie plugin login stepfun-plan 4")
            return paid.fetch(url, init)
          },
        }
      },
      async usage(getAuth) {
        const auth = await getAuth()
        const account = planAccount(auth)
        const key = auth?.metadata?.desktop
        if (!key) {
          const card = await plan.auth.usage(async () => account)
          await remind?.(auth, card.windows.find(window => window.name === "赠额"))
          return quotaCard(card, undefined, showDeepSeek)
        }
        const [subscription, desktop] = await Promise.all([
          plan.auth.usage(async () => account).catch(() => ({ error: "请检查套餐登录" })),
          desktopUsage(key).catch(() => ({ error: "请重新登录 Step Code 账号" })),
        ])
        await remind?.(auth, desktop.gift)
        return quotaCard({ user: options.displayName, ...subscription }, desktop, showDeepSeek)
      },
    },
    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const account = planAccount(auth)
        const desktop = auth?.metadata?.desktop
        if (!desktop) return plan.provider.models(provider, { auth: account })
        if (!account) return desktopModels(desktop)
        const [catalog, local] = await Promise.all([
          plan.provider.models(provider, { auth: account }),
          desktopModels(desktop).catch(() => ({})),
        ])
        return { ...catalog, ...local }
      },
    },
    search: {
      stepfun: {
        ...search,
        execute(query, ctx = {}) {
          return search.execute(query, { ...ctx, getAuth: async () => planAccount(await ctx.getAuth?.()) })
        },
      },
    },
  }
}
