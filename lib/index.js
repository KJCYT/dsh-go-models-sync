// description: OpenCode Go 套餐模型同步 + 额度显示：拉官方 /v1/models 与 models.dev 能力表，按协议分流写入三条托管路由（齐全，含目录已收录模型并复刻其 compat/思考档位），并对外提供 /plugins/dsh-go-models-sync/{state,refresh} 额度接口，配合客户端额度条。
//
// dsh-go-models-sync —— 为什么存在：
// pi-ai 内置目录里的 opencode-go 路由是"兼容性数据库"（每模型自带协议 / baseUrl /
// compat 开关），发布节奏跟不上 OpenCode Go 套餐的模型更新；而目录路由上手工添加
// 新模型会被 "needs an api" 拒绝（models 条目没有 api 字段，协议是路由级概念）。
// 本插件维护三条按协议钉死的手工声明路由，把网关当前在售的全部模型写进 llm-pi-ai
// 设置（settings.mutate 走校验 + 热重载）。
//
// 齐全性（v3）：默认不再与目录路由去重——三条分类路由承载网关全部在售模型，
// 并对目录已收录的模型复刻其 pi-ai compat 与思考档位映射（见 CATALOG_FACTS），
// 避免迁移后能力降级。想恢复"只列目录未收录的模型"，
// 把配置项 dedupeCatalog 设为 true。
//   已知无法复刻的一处：grok-4.5 的 compat.sessionAffinityFormat 在 llm-pi-ai 的
//   设置 schema 里是 withhold（不可配置），迁到托管路由后该开关丢失。
//
// 额度显示（v3）：宿主侧按官方 GET {go}/v1/usage 取 5h 滚动 / 本周 / 本月
// 三窗口配额，凭据经 ctx.credentials 按 apiKeyEnv 解析，结果缓存后由两条 web
// 路由供给浏览器；客户端额度条注册在 conversation.composer.dock，仅当当前模型
// 来自本插件三条路由时可见。
//
// v4（适配 dsh 0.2.x）：
//  1. **设置命名空间不再固定为 "llm-pi-ai"**：0.2.x 的 settings 以 *loader 条目 id*
//     为 ns（本 profile 里是 "include:llm-pi-ai"），describe() 里按 id 找不到就直接
//     mutate 会失败。改为从 describe() 动态解析（见 findLlmDescriptor）。
//  2. 网关 base URL 迁到官方文档的 https://opencode.ai/inference/go
//     （/zen/go 仍在服务，但已不是文档口径）。
//  3. 新增 pruneUnadvertised：网关下架且目录未收录的条目，默认保留（可能是用户
//     手加）；置 true 时按"网关清单"清掉（用于一次性清理历史同步残留）。
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const NS = 'llm-pi-ai'
const CATALOG_ROUTE = 'opencode-go'
const GO_ROOT = 'https://opencode.ai/inference/go'
const DEFAULT_ENDPOINT = `${GO_ROOT}/v1/models`
const DEFAULT_FACTS_ENDPOINT = 'https://models.dev/api.json'
const DEFAULT_USAGE_ENDPOINT = `${GO_ROOT}/v1/usage`
const DEFAULT_API_KEY_ENV = 'OPENCODE_GO_API_KEY'
const DEFAULT_REFRESH_HOURS = 6
const DEFAULT_USAGE_REFRESH_MS = 60_000
const DEFAULT_USAGE_TIMEOUT_MS = 10_000
const FETCH_TIMEOUT_MS = 30_000
const FACTS_TIMEOUT_MS = 60_000
const FIRST_RUN_DELAY_MS = 10_000
const MS_PER_HOUR = 3_600_000
const USAGE_WINDOW_KEYS = ['rolling', 'weekly', 'monthly']

// 三条托管路由：同一网关，三种 wire protocol。
// anthropic-messages 的 baseUrl 不带 /v1（Anthropic SDK 自行追加 /v1/messages，
// 与 pi-ai 目录中 anthropic 组模型的 baseUrl 一致）。
const ROUTES = [
  { key: 'oc', id: 'opencode-go-chat', api: 'openai-completions', baseURL: `${GO_ROOT}/v1`, displayName: 'OpenCode Go (chat/completions)' },
  { key: 'am', id: 'opencode-go-messages', api: 'anthropic-messages', baseURL: GO_ROOT, displayName: 'OpenCode Go (anthropic messages)' },
  { key: 'or', id: 'opencode-go-responses', api: 'openai-responses', baseURL: `${GO_ROOT}/v1`, displayName: 'OpenCode Go (responses)' },
]

// 分类路由里"目录未收录模型"的兜底 compat：网关是第三方兼容层，不开 store、
// 不认 developer role，输出上限字段用 max_tokens。目录收录者仍照抄目录。
const GENERIC_CHAT_COMPAT = { supportsStore: false, supportsDeveloperRole: false, maxTokensField: 'max_tokens' }

// 协议分类种子：OpenCode Go 官方文档的"模型 → 端点"表（/docs/console/go）。
// oc = /openai/v1/chat/completions，am = /anthropic/v1/messages，
// or = /openai/v1/responses。Console 会把别的协议翻译成模型原生协议，所以分类
// 只影响走哪条托管路由，不影响可用性。
const EXPLICIT_PROTOCOL = new Map(Object.entries({
  // /openai/v1/responses → openai-responses
  'grok-4.7': 'or',
  'grok-4.6': 'or',
  'grok-4.5': 'or',
  'gpt-6-luna': 'or',
  'gpt-5.6-luna': 'or',
  'muse-spark-1.3-contributor': 'or',
  'muse-spark-1.2-contributor': 'or',
  // /anthropic/v1/messages → anthropic-messages
  'claude-haiku-5-5': 'am',
  'minimax-m3': 'am',
  'minimax-m2.7': 'am',
  'minimax-m2.5': 'am',
  'qwen3.8-max': 'am',
  'qwen3.8-flash': 'am',
  'qwen3.7-max': 'am',
  'qwen3.7-plus': 'am',
  'qwen3.6-plus': 'am',
  'qwen3.5-plus': 'am',
  // /openai/v1/chat/completions → openai-completions
  'glm-5.3-flash': 'oc',
  'glm-5.3': 'oc',
  'glm-5.2': 'oc',
  'glm-5.1': 'oc',
  'glm-5': 'oc',
  'kimi-k3.1-pro': 'oc',
  'kimi-k3': 'oc',
  'kimi-k2.7-code': 'oc',
  'kimi-k2.6': 'oc',
  'kimi-k2.5': 'oc',
  'longcat-2.0': 'oc',
  'deepseek-v4.1-flash': 'oc',
  'deepseek-flash': 'oc',
  'deepseek-v4-pro': 'oc',
  'deepseek-v4-flash': 'oc',
  'deepseek-v4-flash-vision-exp': 'oc',
  'mimo-v2.6-pro': 'oc',
  'mimo-v2.6-flash': 'oc',
  'mimo-v2.5': 'oc',
  'mimo-v2.5-pro': 'oc',
  'mimo-v2-pro': 'oc',
  'mimo-v2-omni': 'oc',
  'minimax-m3.1-flash': 'oc',
  'step-5-preview': 'oc',
  'beam-free': 'oc',
  'iceman-contributor-free': 'oc',
  'gemini-4-argon': 'oc',
  'hy4-preview': 'oc',
  'hy3': 'oc',
  'hy3-preview': 'oc',
  'space-bunny-free': 'oc',
  'omen-alpha': 'oc',
}))

// 种子表没有的模型按家族前缀推断（官方新增模型通常落在已知家族）。
const PREFIX_RULES = [
  [/^(minimax-m|qwen\d)/, 'am'],
  [/^(grok-|gpt-|muse-spark)/, 'or'],
  [/^(glm-|kimi-|deepseek|mimo-|hy\d|longcat|omen|space-bunny|ox-)/, 'oc'],
]

// 运行中安装的 pi-ai opencode-go 目录事实（28 条，取自 dsh 0.2.1-rc.2 自带的
// `@earendil-works/pi-ai/dist/providers/data/opencode-go.json`）。**目录优先于
// 文档表**：api 决定模型落在哪条分类路由；image/ctx/out/compat/thinking 照抄
// 目录，使模型迁移到托管路由后能力不降级。
//   注 1：目录里的 sessionAffinityFormat / supportsMidConvo* / supportsAdditionalTools
//   在 llm-pi-ai 的 compat schema 里不存在（不可配置），此处已剔除。
//   注 2：0.2.x 起目录条目的 key 是 "type:id"（如 chat:gpt-6-luna），生成时必须按
//   entry.id 取值，不能按 key 切分。
//   注 3：thinking 只保留目录里非 null 的档位；catalogReasoning() 按需补 off。
const API_TO_KEY = { 'openai-completions': 'oc', 'anthropic-messages': 'am', 'openai-responses': 'or' }
const DEEPSEEK_COMPAT = { supportsStore: false, supportsDeveloperRole: false, maxTokensField: 'max_tokens', requiresReasoningContentOnAssistantMessages: true, thinkingFormat: 'deepseek' }
const CATALOG_FACTS = {
  'cat-jam-free': { api: 'openai-completions', ctx: 262144, out: 131072, compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: true, maxTokensField: 'max_tokens' }, thinking: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } },
  'claude-haiku-5-5': { api: 'anthropic-messages', image: true, ctx: 1000000, out: 128000, compat: { forceAdaptiveThinking: true, supportsTemperature: false }, thinking: { xhigh: 'xhigh', max: 'max' } },
  'deepseek-v4-pro': { api: 'openai-completions', ctx: 1000000, out: 384000, compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: true, maxTokensField: 'max_tokens', requiresReasoningContentOnAssistantMessages: true, thinkingFormat: 'deepseek' }, thinking: { high: 'high', max: 'max' } },
  'deepseek-v4.1-flash': { api: 'openai-completions', image: true, ctx: 1000000, out: 384000, compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: true, maxTokensField: 'max_tokens', requiresReasoningContentOnAssistantMessages: true, thinkingFormat: 'deepseek' }, thinking: { low: 'low', high: 'high', max: 'max' } },
  'glm-5.2': { api: 'openai-completions', ctx: 1000000, out: 131072, compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: true, maxTokensField: 'max_tokens' }, thinking: { high: 'high', max: 'max' } },
  'glm-5.3': { api: 'openai-completions', ctx: 1000000, out: 131072, compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: true, maxTokensField: 'max_tokens' }, thinking: { low: 'low', high: 'high', max: 'max' } },
  'glm-5.3-flash': { api: 'openai-completions', image: true, ctx: 1000000, out: 131072, compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: true, maxTokensField: 'max_tokens' }, thinking: { low: 'low', high: 'high', max: 'max' } },
  'gpt-5.6-luna': { api: 'openai-responses', image: true, ctx: 1050000, out: 128000, thinking: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } },
  'gpt-6-luna': { api: 'openai-responses', image: true, ctx: 1050000, out: 128000, thinking: { off: 'none', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } },
  'grok-4.7': { api: 'openai-responses', image: true, ctx: 500000, out: 500000, thinking: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' } },
  'hy3': { api: 'openai-completions', ctx: 256000, out: 128000, compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: true, maxTokensField: 'max_tokens' }, thinking: { off: 'none', low: 'low', high: 'high' } },
  'hy4-preview': { api: 'openai-completions', ctx: 1024000, out: 64000, compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: true, maxTokensField: 'max_tokens' }, thinking: { off: 'none', high: 'high' } },
  'kimi-k2.7-code': { api: 'openai-completions', image: true, ctx: 262144, out: 262144, compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: true, maxTokensField: 'max_tokens' } },
  'kimi-k3': { api: 'openai-completions', image: true, ctx: 1048576, out: 131072, compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: true, maxTokensField: 'max_tokens' }, thinking: { max: 'max' } },
  'longcat-2.0': { api: 'openai-completions', ctx: 1000000, out: 131072, compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: true, maxTokensField: 'max_tokens' } },
  'longcat-2.5-preview-free': { api: 'openai-completions', image: true, ctx: 1000000, out: 131072, compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: true, maxTokensField: 'max_tokens' } },
  'mimo-v2.5': { api: 'openai-completions', image: true, ctx: 1000000, out: 128000, compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: true, maxTokensField: 'max_tokens' } },
  'mimo-v2.5-pro': { api: 'openai-completions', ctx: 1048576, out: 128000, compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: true, maxTokensField: 'max_tokens' } },
  'mimo-v2.6-flash': { api: 'openai-completions', image: true, ctx: 1048576, out: 131072, compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: true, maxTokensField: 'max_tokens' } },
  'mimo-v2.6-pro': { api: 'openai-completions', image: true, ctx: 1048576, out: 131072, compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: true, maxTokensField: 'max_tokens' } },
  'minimax-m3': { api: 'anthropic-messages', image: true, ctx: 1000000, out: 131072 },
  'muse-spark-1.2-contributor': { api: 'openai-responses', image: true, ctx: 1048576, out: 131072, thinking: { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' } },
  'muse-spark-1.3-contributor': { api: 'openai-responses', image: true, ctx: 1048576, out: 131072, thinking: { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' } },
  'qwen3.7-plus': { api: 'anthropic-messages', image: true, ctx: 1000000, out: 65536 },
  'qwen3.8-flash': { api: 'anthropic-messages', image: true, ctx: 1000000, out: 131072, compat: { allowEmptySignature: true } },
  'qwen3.8-max': { api: 'anthropic-messages', image: true, ctx: 1000000, out: 131072 },
  'space-bunny': { api: 'openai-completions', image: true, ctx: 1048576, out: 524288, compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: true, maxTokensField: 'max_tokens' }, thinking: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } },
  'step-5-preview-free': { api: 'openai-completions', image: true, ctx: 1000000, out: 65536, compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: true, maxTokensField: 'max_tokens' }, thinking: { low: 'low', medium: 'medium', high: 'high' } },
}
const ALL_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

// 内置能力快照：models.dev 缺项时兜底（network 失败或无该模型条目）。
// vision = 含 image 输入；ctx/out = 上下文/输出上限；efforts = 推理档位线值；
// reasoning = 是否推理模型（决定兜底档位是否声明）。
const SNAPSHOT = {
  'deepseek-flash': { vision: false, ctx: 1000000, out: 384000, efforts: ['low', 'high', 'max'], reasoning: true },
  'hy3-preview': { vision: false, ctx: 256000, out: 128000, reasoning: false },
  'ox-alpha-free': { vision: true, ctx: 1000000, out: 131072, efforts: ['low', 'high', 'max'], reasoning: true },
}

function classify(id) {
  const catalog = CATALOG_FACTS[id]
  if (catalog !== undefined) return { protocol: API_TO_KEY[catalog.api], via: 'catalog' }
  const explicit = EXPLICIT_PROTOCOL.get(id)
  if (explicit !== undefined) return { protocol: explicit, via: 'explicit' }
  for (const [pattern, protocol] of PREFIX_RULES) {
    if (pattern.test(id)) return { protocol, via: 'prefix' }
  }
  return { protocol: 'oc', via: 'default' }
}

/**
 * 把一条 models.dev 能力记录压成本插件使用的字段。
 * MODALITIES 只认 text|image：audio/video/pdf 不进 input（over-claim 会被网关
 * 中途拒绝且消息已落盘，代价高于少报）。
 */
function factsFromModelsDev(record) {
  if (record === null || typeof record !== 'object') return undefined
  const modalities = record.modalities !== null && typeof record.modalities === 'object' ? record.modalities : undefined
  const input = Array.isArray(modalities?.input) ? modalities.input : []
  const vision = record.attachment === true || input.includes('image')
  const limit = record.limit !== null && typeof record.limit === 'object' ? record.limit : undefined
  const ctx = Number.isInteger(limit?.context) && limit.context > 0 ? limit.context : undefined
  const out = Number.isInteger(limit?.output) && limit.output > 0 ? limit.output : undefined
  const options = Array.isArray(record.reasoning_options) ? record.reasoning_options : []
  const effort = options.find((option) => option !== null && typeof option === 'object' && option.type === 'effort')
  const efforts = Array.isArray(effort?.values)
    ? effort.values.filter((value) => typeof value === 'string' && ALL_THINKING_LEVELS.includes(value))
    : undefined
  return {
    vision,
    reasoning: record.reasoning === true,
    ctx,
    out,
    ...(efforts !== undefined && efforts.length > 0 ? { efforts } : {}),
  }
}

/**
 * 目录映射 → 可直接写入的 reasoningEfforts。
 * 目录只保留"模型真的提供"的档位（null/缺省都是不提供），所以这里不再凭
 * BASE_THINKING_LEVELS 补身份档位；唯一的补全是 off——目录没写 off 且模型不是
 * 强制思考（forceAdaptiveThinking）时，按"可关闭"处理，否则用户无法关掉思考。
 */
function catalogReasoning(id) {
  const facts = CATALOG_FACTS[id]
  const map = facts?.thinking
  if (map === undefined) return undefined
  const declared = {}
  for (const level of ALL_THINKING_LEVELS) {
    if (!Object.prototype.hasOwnProperty.call(map, level)) continue
    const wire = map[level]
    if (wire === null) continue
    declared[level] = wire
  }
  if (!Object.prototype.hasOwnProperty.call(declared, 'off') && facts?.compat?.forceAdaptiveThinking !== true) {
    declared.off = null
  }
  return Object.keys(declared).some((level) => level !== 'off') ? declared : undefined
}

/** 一条模型条目的推理档位：目录映射 → models.dev 档位 → 推理模型的保守三档。 */
function reasoningFor(id, facts, snapshot) {
  const fromCatalog = catalogReasoning(id)
  if (fromCatalog !== undefined) return fromCatalog
  const levels = facts?.efforts ?? snapshot?.efforts
  if (Array.isArray(levels) && levels.length > 0) {
    const declared = { off: null }
    for (const level of levels) declared[level] = level
    return declared
  }
  const reasoning = facts?.reasoning ?? snapshot?.reasoning
  if (reasoning === true) return { off: null, low: 'low', medium: 'medium', high: 'high' }
  return undefined
}

function errText(error) {
  return error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error)
}

function jsonText(value) {
  return JSON.stringify(value, null, 2)
}

/**
 * 键序无关的结构规范化（变更检测用；避免端点顺序或字段顺序抖动触发无谓写入）。
 * 注意 `canonical()` 返回的是**字符串**：早期版本这里返回对象、再用 `===` 比较，
 * 永远为 false，结果每 6 小时都把三条路由整体重写一遍（连带触发 HMR 重排）。
 */
function normalized(value) {
  if (Array.isArray(value)) return value.map(normalized)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = normalized(value[key])
    return out
  }
  return value === undefined ? null : value
}

function canonical(value) {
  return JSON.stringify(normalized(value))
}

function byId(a, b) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/** 已存路由的身份字段（协议 / baseURL）是否与目标定义漂移。 */
function profileDrift(storedProfile, route) {
  if (!isPlainObject(storedProfile)) return true
  return storedProfile.api !== route.api || storedProfile.baseURL !== route.baseURL
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 判定一个 settings 描述符是不是 llm-pi-ai 那一条。
 * dsh 0.2.x 的 ns 是 loader 条目 id：可能是裸的 "llm-pi-ai"，也可能被 bundle
 * include 包成 "include:llm-pi-ai"（本机就是这种），还可能有别的前缀；最后以
 * "值里有 providers 字典"兜底，避免改版换了包裹方式就整轮失败。
 */
function isLlmDescriptor(descriptor) {
  const ns = descriptor?.ns
  if (typeof ns === 'string') {
    if (ns === NS) return true
    if (ns.endsWith(`:${NS}`) || ns.endsWith(`/${NS}`)) return true
  }
  return isPlainObject(descriptor?.value) && isPlainObject(descriptor.value.providers)
}

/**
 * 在 HMR 事务上下文之外执行一次写操作。
 * dsh 0.2.x 的 HMR 用 AsyncLocalStorage 标记"当前处于事务中"，而插件 apply 期间
 * 创建的定时器/微任务会继承该标记——即使几秒后回调，runExclusive 仍判定为嵌套
 * 事务并抛错（实测会把 dsh 启动打成 fatal load failure）。这里借用
 * `hmr.executing.exit()` 把回调放到无标记的上下文；拿不到 HMR 内部字段时就按
 * 普通上下文执行（没有 HMR 的部署本来就不受影响）。
 */
function outsideHmr(ctx, operation) {
  try {
    const hmr = typeof ctx?.get === 'function' ? ctx.get('hmr') : undefined
    const storage = hmr?.executing
    if (storage !== null && typeof storage === 'object'
      && typeof storage.exit === 'function'
      && typeof storage.getStore === 'function'
      && storage.getStore() !== undefined) {
      return storage.exit(operation)
    }
  } catch {
    /* 内部字段不可用时退化为普通执行 */
  }
  return operation()
}

/**
 * 一条已存条目里"用户真正表达过"的字段，用于覆盖本轮算出的事实。
 * 空 input（等价于未表态）与空/噪声 compat 一律丢弃；其余字段尊重用户。
 */
function explicitFields(entry) {
  if (!isPlainObject(entry)) return {}
  const out = {}
  for (const [key, value] of Object.entries(entry)) {
    if (key === 'id' || value === undefined) continue
    if (key === 'input') {
      if (Array.isArray(value) && value.length > 0) out[key] = value
      continue
    }
    if (key === 'compat') {
      if (isPlainObject(value) && Object.keys(value).length > 0) out[key] = value
      continue
    }
    out[key] = value
  }
  return out
}

/** 本轮算出的权威条目（不含任何文档遗留噪声）。目录事实优先，其次 models.dev，最后快照。 */
function entryFor(id, facts, protocolKey) {
  const catalog = CATALOG_FACTS[id]
  const snapshot = isPlainObject(SNAPSHOT[id]) ? SNAPSHOT[id] : undefined
  const entry = { id }
  const vision = catalog !== undefined ? catalog.image === true : (facts?.vision ?? snapshot?.vision)
  if (vision === true) entry.input = ['text', 'image']
  const ctx = catalog?.ctx ?? facts?.ctx ?? snapshot?.ctx
  if (Number.isInteger(ctx) && ctx > 0) entry.contextWindow = ctx
  const out = catalog?.out ?? facts?.out ?? snapshot?.out
  if (Number.isInteger(out) && out > 0) entry.maxTokens = out
  const reasoning = reasoningFor(id, facts, snapshot)
  if (reasoning !== undefined) entry.reasoningEfforts = reasoning
  // 目录未收录的模型：chat 路由给一份兼容层兜底 compat（不开 store / 不认
  // developer role / 输出上限走 max_tokens），其余协议交给 pi-ai 默认值。
  const compat = catalog?.compat
    ?? (/^deepseek/.test(id) ? DEEPSEEK_COMPAT : (protocolKey === 'oc' ? GENERIC_CHAT_COMPAT : undefined))
  if (compat !== undefined) entry.compat = { ...compat }
  return entry
}

/** 解析 /v1/usage 响应为三窗口（缺失窗口丢弃；全部缺失视为无数据）。 */
function parseUsageBody(body) {
  if (!isPlainObject(body)) return undefined
  const usage = body.usage
  if (!isPlainObject(usage)) return undefined
  const out = {}
  for (const key of USAGE_WINDOW_KEYS) {
    const window = usage[key]
    if (!isPlainObject(window)) continue
    if (typeof window.percent !== 'number' || typeof window.resetsAt !== 'string') continue
    out[key] = {
      status: typeof window.status === 'string' ? window.status : 'ok',
      percent: window.percent,
      resetsAt: window.resetsAt,
    }
  }
  return out.rolling !== undefined || out.weekly !== undefined || out.monthly !== undefined ? out : undefined
}

export default {
  inject: ['timer'],
  apply(ctx, config) {
    const log = ctx.logger
    const pkgRoot = dirname(dirname(fileURLToPath(import.meta.url)))

    let endpoint = typeof config?.endpoint === 'string' && config.endpoint.trim().length > 0 ? config.endpoint.trim() : DEFAULT_ENDPOINT
    let factsEndpoint = typeof config?.factsEndpoint === 'string' && config.factsEndpoint.trim().length > 0 ? config.factsEndpoint.trim() : DEFAULT_FACTS_ENDPOINT
    let usageEndpoint = typeof config?.usageEndpoint === 'string' && config.usageEndpoint.trim().length > 0 ? config.usageEndpoint.trim() : DEFAULT_USAGE_ENDPOINT
    let refreshHours = Number(config?.refreshHours) > 0 ? Number(config.refreshHours) : DEFAULT_REFRESH_HOURS
    let usageRefreshMs = Number(config?.usageRefreshMs) > 0 ? Number(config.usageRefreshMs) : DEFAULT_USAGE_REFRESH_MS
    let usageTimeoutMs = Number(config?.usageTimeoutMs) > 0 ? Number(config.usageTimeoutMs) : DEFAULT_USAGE_TIMEOUT_MS
    // 默认齐全：三条分类路由承载网关全部在售模型（含目录已收录者，复刻其 compat/档位）。
    let dedupeCatalog = config?.dedupeCatalog === true
    // 网关已下架、目录也未收录的存量条目：默认保留（可能是用户手加）；
    // 置 true 时按网关清单清掉（一次性清理历史同步残留）。
    let pruneUnadvertised = config?.pruneUnadvertised === true
    let keyRef = typeof config?.apiKeyEnv === 'string' && config.apiKeyEnv.trim().length > 0 ? config.apiKeyEnv.trim() : DEFAULT_API_KEY_ENV

    // 包目录下的 dsh-go-models-sync.config.json 可覆盖以上项（row config 可能被
    // 注入器丢掉，用文件兜底；每轮同步前重读，改动即时生效）。
    async function reloadConfig() {
      try {
        const raw = JSON.parse(await readFile(join(pkgRoot, 'dsh-go-models-sync.config.json'), 'utf8'))
        if (typeof raw.endpoint === 'string' && raw.endpoint.trim().length > 0) endpoint = raw.endpoint.trim()
        if (typeof raw.factsEndpoint === 'string' && raw.factsEndpoint.trim().length > 0) factsEndpoint = raw.factsEndpoint.trim()
        if (typeof raw.usageEndpoint === 'string' && raw.usageEndpoint.trim().length > 0) usageEndpoint = raw.usageEndpoint.trim()
        if (typeof raw.apiKeyEnv === 'string' && raw.apiKeyEnv.trim().length > 0) keyRef = raw.apiKeyEnv.trim()
        if (Number(raw.refreshHours) > 0) refreshHours = Number(raw.refreshHours)
        if (Number(raw.usageRefreshMs) > 0) usageRefreshMs = Number(raw.usageRefreshMs)
        if (Number(raw.usageTimeoutMs) > 0) usageTimeoutMs = Number(raw.usageTimeoutMs)
        if (typeof raw.dedupeCatalog === 'boolean') dedupeCatalog = raw.dedupeCatalog
        if (typeof raw.pruneUnadvertised === 'boolean') pruneUnadvertised = raw.pruneUnadvertised
      } catch {
        /* 无配置文件或不可解析：保持默认 */
      }
    }

    // —— 单飞行队列：定时、手动、boot 全部串行，失败不污染后续 ——
    let chain = Promise.resolve()
    function enqueue(reason, dryRun) {
      const task = chain.then(() => runSync(reason, dryRun))
      chain = task.catch(() => {})
      return task
    }

    // HMR 事务冲突（或写设置偶发失败）后的退避重试：不要等到 6 小时后那班车。
    const RETRY_DELAYS_MS = [15_000, 60_000, 180_000]
    async function runQueued(reason, dryRun = false, attempt = 0) {
      let result
      try {
        result = await enqueue(reason, dryRun)
      } catch (error) {
        // 队列本身已经吞掉失败，这里只是最后一道保险，绝不让 rejection 冒到
        // 定时器回调外面（0.2.x 会把未处理的 rejection 当成加载失败）。
        log.warn(`[go-models-sync] ${reason} cycle failed: ${errText(error)}`)
        return { ok: false, error: errText(error) }
      }
      if (result?.retryable === true && attempt < RETRY_DELAYS_MS.length && !stopped) {
        const delay = RETRY_DELAYS_MS[attempt]
        log.warn(`[go-models-sync] settings write blocked by the loader; retrying in ${Math.round(delay / 1000)}s`)
        await new Promise((resolve) => { ctx.timeout(resolve, delay) })
        return runQueued(reason, dryRun, attempt + 1)
      }
      return result
    }

    /** 等 Loader 把整个组合装完，再让出一拍，避免在初次组合中途写设置。 */
    async function waitForLoader() {
      try {
        const loader = ctx.root?.loader
        if (loader !== undefined && typeof loader.await === 'function') await loader.await()
      } catch {
        /* 没有 loader 或已被销毁：按既定延迟继续 */
      }
      await new Promise((resolve) => { ctx.timeout(resolve, 2_000) })
    }

    // —— 定时：每轮结束后按当前配置重新排下一轮（改 config.json 免重启生效）——
    let stopped = false
    let pendingTimer
    function scheduleNext() {
      if (stopped) return
      const delay = Math.max(0.1, refreshHours) * MS_PER_HOUR
      try { pendingTimer?.() } catch { /* best-effort */ }
      pendingTimer = ctx.timeout(() => {
        void runQueued('timer').then(scheduleNext, scheduleNext)
      }, delay)
    }

    /** 网关在售清单（权威来源：官方 /v1/models）。失败软返回 undefined：整轮跳过。 */
    async function fetchAdvertised() {
      try {
        const response = await fetch(endpoint, {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        })
        if (!response.ok) throw new Error(`${endpoint} answered ${response.status}`)
        const body = await response.json()
        const advertised = []
        for (const raw of Array.isArray(body?.data) ? body.data : []) {
          const id = typeof raw?.id === 'string' ? raw.id.trim() : ''
          if (id.length > 0 && !advertised.includes(id)) advertised.push(id)
        }
        if (advertised.length === 0) throw new Error('endpoint returned no model ids')
        return advertised
      } catch (error) {
        log.warn(`[go-models-sync] advertised list unavailable (${errText(error)}); skipping this cycle`)
        return undefined
      }
    }

    /**
     * 能力事实（models.dev opencode-go 表）。
     * 失败时先退回"上一次成功的表"（同一进程内缓存），再退回内置快照——否则一次
     * 网络抖动就会让新模型的 ctx/out/视觉全部丢失（实测会 60s 超时）。
     */
    let factsCache
    async function fetchFacts() {
      try {
        const response = await fetch(factsEndpoint, {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(FACTS_TIMEOUT_MS),
        })
        if (!response.ok) throw new Error(`${factsEndpoint} answered ${response.status}`)
        const body = await response.json()
        const provider = body?.[CATALOG_ROUTE]
        const models = isPlainObject(provider) && isPlainObject(provider.models) ? provider.models : undefined
        if (models === undefined) throw new Error(`${factsEndpoint} has no "${CATALOG_ROUTE}" provider table`)
        factsCache = models
        return models
      } catch (error) {
        if (factsCache !== undefined) {
          log.warn(`[go-models-sync] capability facts unavailable (${errText(error)}); reusing the last cached table`)
          return factsCache
        }
        log.warn(`[go-models-sync] capability facts unavailable (${errText(error)}); using built-in snapshot`)
        return undefined
      }
    }

    async function runSync(reason, dryRun) {
      const settings = ctx.get('settings')
      if (settings === undefined) throw new Error('settings service unavailable')
      await reloadConfig()

      const advertised = await fetchAdvertised()
      if (advertised === undefined) return { ok: false, reason, skipped: 'advertised list unavailable' }
      const factTable = await fetchFacts()
      let factsHits = 0

      // 目录路由已覆盖的模型（仅在 dedupeCatalog 时用于排除）。
      const llm = ctx.get('llm')
      let covered = new Set()
      if (dedupeCatalog && llm !== undefined) {
        try {
          covered = new Set((await llm.listModels(CATALOG_ROUTE)).map((m) => m.id))
        } catch (error) {
          log.warn(`[go-models-sync] listing ${CATALOG_ROUTE} failed (${errText(error)}); catalog dedupe skipped this cycle`)
        }
      }

      const buckets = { oc: [], am: [], or: [] }
      const factsById = new Map()
      const unclassified = []
      const prefixGuessed = []
      for (const id of advertised) {
        if (covered.has(id)) continue
        const { protocol, via } = classify(id)
        buckets[protocol].push(id)
        if (via === 'default') unclassified.push(id)
        else if (via === 'prefix') prefixGuessed.push(id)
        const facts = factTable !== undefined ? factsFromModelsDev(factTable[id]) : undefined
        if (facts !== undefined) factsHits += 1
        factsById.set(id, facts)
      }

      // 读 RAW 用户层（describe().user）：get() 会把缺省数组/字典物化成 []/{...}，
      // 当作"用户已设置"合并回来会污染文档、并让物化出的 input: [] 盖掉视觉声明。
      //
      // dsh 0.2.x 起 settings 的命名空间是 **loader 条目 id**，本 profile 里
      // llm-pi-ai 由 bundle include 引入，id 是 "include:llm-pi-ai"；写死 "llm-pi-ai"
      // 会 describe 找不到、mutate 直接失败。所以先按"条目 id 可能是裸名 / 带
      // include: 前缀 / 带其它前缀"逐个匹配，最后退到"值里有 providers 字典"。
      const descriptorsRaw = settings.describe()
      const descriptors = Array.isArray(descriptorsRaw) ? descriptorsRaw : []
      const descriptor = descriptors.find(isLlmDescriptor)
      if (descriptor === undefined) {
        return { ok: false, reason, error: `no llm-pi-ai settings entry found among [${descriptors.map((d) => d.ns).join(', ')}]` }
      }
      const ns = descriptor.ns
      const rawRoot = isPlainObject(descriptor.user) ? descriptor.user : {}
      const resolved = isPlainObject(descriptor.value) ? descriptor.value : {}
      const resolvedProviders = isPlainObject(resolved.providers) ? resolved.providers : {}
      const rawProviders = isPlainObject(rawRoot.providers) ? rawRoot.providers : {}
      const providers = { ...resolvedProviders, ...rawProviders }
      const catalogProfile = isPlainObject(providers[CATALOG_ROUTE]) ? providers[CATALOG_ROUTE] : {}
      // 凭据引用与公共头继承自目录路由；目录路由不存在时用配置/默认值兜底，
      // 这样即使删掉 opencode-go 段，三条托管路由仍能独立工作。
      const inheritedKey = typeof catalogProfile.apiKeyEnv === 'string' && catalogProfile.apiKeyEnv.length > 0 ? catalogProfile.apiKeyEnv : undefined
      if (inheritedKey !== undefined) keyRef = inheritedKey
      const apiKeyEnv = keyRef
      const headers = isPlainObject(catalogProfile.headers) ? catalogProfile.headers : undefined
      const expectedRevision = typeof descriptor?.revision === 'number' ? descriptor.revision : undefined

      const ops = []
      const perRoute = []
      for (const route of ROUTES) {
        const storedProfile = providers[route.id]
        const storedModels = isPlainObject(storedProfile) && Array.isArray(storedProfile.models) ? storedProfile.models : []
        const storedById = new Map(storedModels.filter((e) => isPlainObject(e) && typeof e.id === 'string').map((e) => [e.id, e]))
        const entries = []
        for (const id of buckets[route.key]) {
          const stored = storedById.get(id)
          entries.push({ ...entryFor(id, factsById.get(id), route.key), ...explicitFields(stored), id })
        }
        // 网关已下架、目录也未收录的存量条目：默认保留（可能是用户手加）；
        // pruneUnadvertised 为 true 时不再保留，交给 removed 统计一起清掉。
        const kept = []
        const mergedIds = new Set(entries.map((e) => e.id))
        for (const e of storedModels) {
          if (!isPlainObject(e) || typeof e.id !== 'string') continue
          if (!mergedIds.has(e.id) && !covered.has(e.id) && !advertised.includes(e.id)) {
            if (pruneUnadvertised) continue
            entries.push({ ...e })
            kept.push(e.id)
          }
        }
        entries.sort(byId)

        const exists = storedProfile !== undefined
        if (entries.length === 0) {
          if (exists) ops.push({ op: 'unset', path: ['providers', route.id] })
          perRoute.push({ route: route.id, action: exists ? 'removed' : 'skipped-empty', models: 0, kept })
          continue
        }
        const nextIds = new Set(entries.map((e) => e.id))
        const added = entries.filter((e) => !storedById.has(e.id)).map((e) => e.id)
        const removed = [...storedById.keys()].filter((id) => !nextIds.has(id))
        const unchanged = canonical(entries) === canonical([...storedModels].sort(byId))
        if (process.env.GO_SYNC_DEBUG === '1') {
          log.info(`[dbg] ${route.id} unchanged=${unchanged} drift=${profileDrift(storedProfile, route)} storedKey=${storedProfile?.apiKeyEnv} key=${apiKeyEnv} total=${entries.length}`)
          if (!unchanged) {
            const a = normalized(entries)
            const b = normalized([...storedModels].sort(byId))
            for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
              const x = JSON.stringify(a[i])
              const y = JSON.stringify(b[i])
              if (x !== y) log.info(`[dbg]   idx ${i}: computed=${x} stored=${y}`)
            }
          }
        }
        if (!exists) {
          ops.push({
            op: 'set',
            path: ['providers', route.id],
            value: {
              displayName: route.displayName,
              api: route.api,
              baseURL: route.baseURL,
              ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
              ...(headers !== undefined ? { headers } : {}),
              models: entries,
            },
          })
          perRoute.push({ route: route.id, action: 'created', models: entries.length, added, removed, kept })
        } else if (!unchanged || profileDrift(storedProfile, route) || (apiKeyEnv !== undefined && storedProfile.apiKeyEnv !== apiKeyEnv)) {
          // 模型清单有变，或路由本身漂移（例如 baseURL 从 /zen/go 迁到
          // /inference/go）时整条重写，顺带把凭据引用/公共头对齐。
          ops.push({
            op: 'set',
            path: ['providers', route.id],
            value: {
              ...storedProfile,
              displayName: storedProfile.displayName ?? route.displayName,
              api: route.api,
              baseURL: route.baseURL,
              ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
              ...(headers !== undefined ? { headers } : {}),
              models: entries,
            },
          })
          perRoute.push({ route: route.id, action: 'updated', models: entries.length, added, removed, kept })
        } else {
          perRoute.push({ route: route.id, action: 'unchanged', models: entries.length, added: [], removed: [], kept })
        }
      }

      const visionCount = [...factsById.values()].filter((f) => f?.vision === true).length
      const summary = {
        ok: true,
        reason,
        ...(dryRun === true ? { dryRun: true } : {}),
        advertised: advertised.length,
        dedupeCatalog,
        pruneUnadvertised,
        settingsNs: ns,
        coveredByCatalog: covered.size,
        capabilityFacts: factTable !== undefined ? `models.dev (${factsHits} matched)` : 'built-in snapshot',
        visionCapable: visionCount,
        apiKeyEnv: apiKeyEnv ?? null,
        perRoute,
        ...(prefixGuessed.length > 0 ? { prefixGuessed } : {}),
        ...(unclassified.length > 0 ? { unclassified, unclassifiedNote: '按 openai-completions 处理；如实际端点不同，请在 lib/index.js 的 EXPLICIT_PROTOCOL 里补一行' } : {}),
      }

      if (dryRun === true) return { ...summary, plannedOps: ops.length }
      if (ops.length === 0) return { ...summary, wrote: 0 }
      if (settings.writable === false) {
        log.warn('[go-models-sync] settings provider is read-only; nothing written')
        return { ...summary, ok: false, error: 'settings not writable' }
      }
      try {
        // dsh 0.2.x：插件在 apply 期间创建的定时器会继承 HMR 事务的
        // AsyncLocalStorage 上下文，10 秒后回调仍被判定"嵌套事务"，写设置会抛
        // "HMR transactions cannot be nested" 并把整个启动打成 fatal。用
        // hmr.executing.exit() 把这次写入拉回普通上下文（见 outsideHmr）。
        await outsideHmr(ctx, () => settings.mutate(ns, ops, expectedRevision))
      } catch (error) {
        const message = errText(error)
        log.warn(`[go-models-sync] settings write failed: ${message}`)
        return { ...summary, ok: false, error: message, retryable: /HMR transaction/i.test(message) }
      }
      log.info(`[go-models-sync] ${reason}: ${ops.length} op(s) — ${perRoute.map((r) => `${r.route}:${r.action}(${r.models})`).join(' ')}`)
      return { ...summary, wrote: ops.length }
    }

    //#region 额度（/v1/usage）—— 供客户端额度条读取
    /** 最近一次成功样本；刷新失败时保留，UI 不闪断。 */
    let usageLastGood = null
    let usageHealth = { status: 'unconfigured', fetchedAt: 0, error: { code: 'idle' } }
    let usageRefreshing = null
    const buildUsageState = () => ({
      ...(usageLastGood !== null ? { usage: usageLastGood.usage, usageFetchedAt: usageLastGood.fetchedAt } : {}),
      health: usageHealth,
    })

    /** 取一次配额样本；所有失败都变成结构化 code（客户端负责本地化）。 */
    async function fetchUsageSample() {
      const credentials = ctx.get('credentials')
      if (credentials === undefined) return { ok: false, code: 'unconfigured' }
      let key
      try {
        key = (await credentials.resolve(keyRef))?.value
      } catch (error) {
        log.warn(`[go-models-sync] credential "${keyRef}" unresolved: ${errText(error)}`)
        key = undefined
      }
      if (typeof key !== 'string' || key.length === 0) return { ok: false, code: 'unconfigured' }
      let response
      try {
        response = await fetch(usageEndpoint, {
          method: 'GET',
          headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', 'User-Agent': 'dsh-go-models-sync/1.0' },
          signal: AbortSignal.timeout(usageTimeoutMs),
        })
      } catch (error) {
        const timeout = error !== null && typeof error === 'object' && error.name === 'TimeoutError'
        return timeout ? { ok: false, code: 'timeout' } : { ok: false, code: 'connect', params: { detail: errText(error) } }
      }
      if (response.status === 401 || response.status === 403) {
        // 401 有两种：密钥无效 / 密钥过期（OpenCode 会回 code=api_key_expired）。
        // 过期时"重新登录不会续期"，必须去 Console 重新生成——UI 文案必须区分开。
        let authCode
        try {
          const authBody = await response.json()
          authCode = authBody?.error?.code
        } catch { /* 非 JSON 401：按无效处理 */ }
        return { ok: false, code: authCode === 'api_key_expired' ? 'expired' : 'unauthorized' }
      }
      if (!response.ok) return { ok: false, code: 'http', params: { status: response.status } }
      let body
      try {
        body = await response.json()
      } catch {
        return { ok: false, code: 'parse' }
      }
      const usage = parseUsageBody(body)
      if (usage === undefined) return { ok: false, code: 'no-data' }
      return { ok: true, usage }
    }

    /** 刷新配额；并发触发共享同一请求。 */
    function refreshUsage() {
      if (usageRefreshing !== null) return usageRefreshing
      usageRefreshing = (async () => {
        const fetchedAt = Date.now()
        const result = await fetchUsageSample()
        if (result.ok) {
          usageLastGood = { usage: result.usage, fetchedAt }
          usageHealth = { status: 'ok', fetchedAt }
        } else {
          usageHealth = {
            status: result.code === 'unconfigured' ? 'unconfigured' : 'error',
            fetchedAt,
            error: { code: result.code, ...(result.params !== undefined ? { params: result.params } : {}) },
          }
          log.debug(`[go-models-sync] usage refresh failed: ${result.code}`)
        }
        return buildUsageState()
      })().finally(() => { usageRefreshing = null })
      return usageRefreshing
    }

    void refreshUsage()
    const usageTimer = ctx.interval(() => { void refreshUsage() }, usageRefreshMs)
    ctx.effect(() => () => { try { usageTimer() } catch { /* best-effort */ } }, 'go-models-sync: usage timer')

    let webRegistered = false
    /** 注册一条 web 路由；重复注册（同一进程里插件被重新 apply）只记一条日志。 */
    function registerRoute(webServer, label, route) {
      try {
        ctx.effect(() => webServer.register(route), `go-models-sync: ${label}`)
        return true
      } catch (error) {
        log.warn(`[go-models-sync] ${label} route not registered: ${errText(error)}`)
        return false
      }
    }
    function registerWebSurface() {
      if (webRegistered) return
      const webServer = ctx.get('webServer') ?? ctx.get('httpServer')
      if (webServer === undefined) return
      const sendJson = (res, payload, status = 200) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(payload))
      }
      const okState = registerRoute(webServer, 'usage state', {
        kind: 'exact',
        path: '/plugins/dsh-go-models-sync/state',
        handler: (_req, res) => { sendJson(res, buildUsageState()) },
      })
      const okRefresh = registerRoute(webServer, 'usage refresh', {
        kind: 'exact',
        path: '/plugins/dsh-go-models-sync/refresh',
        handler: async (_req, res) => {
          try {
            sendJson(res, await refreshUsage())
          } catch (error) {
            log.warn(`[go-models-sync] usage refresh crashed: ${errText(error)}`)
            sendJson(res, buildUsageState(), 500)
          }
        },
      })
      // 只有全都注册成功才标记，避免"一条失败就永久不再尝试"。
      webRegistered = okState && okRefresh
    }
    registerWebSurface()
    ctx.on('internal/service', (serviceName) => {
      if (serviceName === 'webServer' || serviceName === 'httpServer') registerWebSurface()
      // tools 服务晚于本行就绪时（行激活顺序不保证），在这里补注册工具。
      if (serviceName === 'tools') registerToolSurface()
    })
    //#endregion

    // —— 手动刷新工具（完整 JSON Schema，不经 defineTool 编译）——
    // bundle 行的激活顺序不保证：tools 服务可能比本行更晚就绪。只在 apply 时试一次
    // 会静默丢掉工具（实测重启后 go_models_refresh 消失），所以 internal/service
    // 事件里见到 tools 再补注册；同进程重复 apply 时旧 fiber 可能还占着名字，退避重试。
    let toolRegistered = false
    let toolRetries = 0
    function scheduleToolRetry() {
      if (toolRetries >= 8) return
      toolRetries += 1
      const retry = ctx.timeout(() => { registerToolSurface() }, 3_000)
      ctx.effect(() => () => { try { retry() } catch { /* best-effort */ } })
    }
    function registerToolSurface() {
      if (toolRegistered) return
      const tools = ctx.get('tools')
      if (tools === undefined || typeof tools.register !== 'function') return
      // 0.3.x 起 tools.get()/register() 在 tool registry 行还没加载时会抛
      // ToolRegistryUnavailableError（0.2.x 只返回 undefined）。注册行与 registry
      // 行的激活顺序不保证，异常从 internal/service 监听器漏出去会升级成
      // fatal load failure，直接让 dsh 起不来——所以把"还没就绪"当作可重试状态。
      let alreadyOwned
      try {
        alreadyOwned = typeof tools.get === 'function' && tools.get('go_models_refresh') !== undefined
      } catch (error) {
        if (toolRetries === 0) log.warn(`[go-models-sync] tool registry not ready yet: ${errText(error)}`)
        scheduleToolRetry()
        return
      }
      if (alreadyOwned) {
        scheduleToolRetry()
        return
      }
      const tool = {
        name: 'go_models_refresh',
        description: '手动触发 OpenCode Go 套餐模型同步：GET https://opencode.ai/inference/go/v1/models 取在售清单，GET https://models.dev/api.json 取真实能力（视觉输入 / 上下文上限 / 输出上限 / 推理档位），按 wire protocol 分流写入 llm-pi-ai 三条托管路由（opencode-go-chat = openai-completions、opencode-go-messages = anthropic-messages、opencode-go-responses = openai-responses），并复刻 pi-ai 目录里已收录模型的 compat 与思考档位。默认齐全（含目录已收录模型）；dedupeCatalog: true 只列目录未收录的模型，pruneUnadvertised: true 会清掉网关已下架的历史条目。插件每 6 小时自动运行一次（可用包目录下 dsh-go-models-sync.config.json 调整）。返回识别到的设置命名空间、各路由的创建/新增/移除明细。',
        parameters: {
          type: 'object',
          properties: {
            dryRun: { type: 'boolean', description: '只计算变更计划，不写入设置。' },
          },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : jsonText(value) }],
        },
        timeoutMs: 120_000,
        async execute(args) {
          try {
            return jsonText(await runQueued('manual', args?.dryRun === true))
          } catch (error) {
            return jsonText({ ok: false, error: errText(error) })
          }
        },
      }
      try {
        const dispose = tools.register(tool)
        toolRegistered = true
        ctx.effect(() => () => { try { dispose() } catch { /* best-effort */ } })
      } catch (error) {
        log.warn(`[go-models-sync] go_models_refresh not registered: ${errText(error)}`)
        scheduleToolRetry()
      }
    }
    registerToolSurface()

    // —— 启动：等 Loader 装完、进程安定后先跑一轮，之后按间隔自续 ——
    const bootTimer = ctx.timeout(() => {
      // 注释保留：绝不能把 runQueued 的 rejection 漏到定时器回调外——0.2.x 的
      // HMR 会把它当成当前事务的失败，直接让 dsh 起不来。
      void (async () => {
        await waitForLoader()
        await runQueued('boot')
      })().then(scheduleNext, scheduleNext)
    }, FIRST_RUN_DELAY_MS)
    ctx.effect(() => () => {
      stopped = true
      try { bootTimer() } catch { /* best-effort */ }
      try { pendingTimer?.() } catch { /* best-effort */ }
    })
  },
}
