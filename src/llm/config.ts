import { DEFAULT_ANTHROPIC_BASE_URL, MODEL_NAME_PATTERN } from './anthropic'
import { DEFAULT_GEMINI_BASE_URL, geminiThinkingError } from './gemini'
import {
  CALL_CATEGORIES, DATA_LEVELS, type BudgetSpec, type CallCategory, type Candidate, type DataLevel,
  type ModelSpec, type PriceEntry, type ProviderSpec, type Routing,
} from './types'

/** What the legacy (no llm section) routing is built from: the resolved model settings after LLM_*. */
export interface LegacyModelSettings {
  baseUrl?: string
  model: string
  compactionModel?: string
  alterModel?: string
  vision: boolean
}

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const GEMINI_THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'default']

type Obj = Record<string, unknown>
const isObj = (value: unknown): value is Obj => !!value && typeof value === 'object' && !Array.isArray(value)

function fields(value: unknown, path: string, allowed: string[]): Obj {
  if (!isObj(value)) throw new Error(`${path} 必须是对象。`)
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`不支持的配置项：${path}.${key}`)
  return value
}
function num(value: unknown, path: string, fallback?: number, integer = false) {
  if (value === undefined && fallback !== undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (integer && !Number.isInteger(value))) {
    throw new Error(`${path} 必须是${integer ? '非负整数' : '非负数'}。`)
  }
  return value
}
function bool(value: unknown, path: string, fallback: boolean) {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw new Error(`${path} 必须是 true 或 false。`)
  return value
}
function timezone(value: unknown, path: string, fallback: string) {
  if (value === undefined) return fallback
  try { new Intl.DateTimeFormat('en-US', { timeZone: String(value) }) } catch { throw new Error(`${path} 时区无效。`) }
  if (typeof value !== 'string') throw new Error(`${path} 时区无效。`)
  return value
}

/** Plain http only for a local proxy; the API key must never cross the network unencrypted. */
export function assertModelBaseUrl(value: string, label: string) {
  let url: URL | undefined
  try { url = new URL(value) } catch {}
  const local = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (!url || !(url.protocol === 'https:' || (url.protocol === 'http:' && local))) throw new Error(`${label} 必须是 https 地址。`)
}

function provider(id: string, value: unknown, storyTimezone: string): ProviderSpec {
  const path = `llm.providers.${id}`
  const raw = fields(value, path, ['protocol', 'baseUrl', 'keyEnv', 'dataPolicy', 'quotaTimezone', 'budget'])
  if (raw.protocol !== 'anthropic' && raw.protocol !== 'gemini') throw new Error(`${path}.protocol 只能是 anthropic 或 gemini。`)
  if (typeof raw.keyEnv !== 'string' || !ENV_NAME.test(raw.keyEnv)) throw new Error(`${path}.keyEnv 必须是环境变量名，例如 DEEPSEEK_API_KEY。`)
  if (!DATA_LEVELS.includes(raw.dataPolicy as DataLevel)) throw new Error(`${path}.dataPolicy 只能是 public、session 或 private。`)
  if (raw.baseUrl !== undefined && typeof raw.baseUrl !== 'string') throw new Error(`${path}.baseUrl 必须是字符串。`)
  const baseUrl = (raw.baseUrl as string | undefined)?.trim() || (raw.protocol === 'gemini' ? DEFAULT_GEMINI_BASE_URL : DEFAULT_ANTHROPIC_BASE_URL)
  assertModelBaseUrl(baseUrl, `${path}.baseUrl`)
  // Free Gemini quotas reset at Pacific midnight.
  const quotaTimezone = timezone(raw.quotaTimezone, `${path}.quotaTimezone`, raw.protocol === 'gemini' ? 'America/Los_Angeles' : storyTimezone)
  return {
    id, protocol: raw.protocol, baseUrl, keyEnv: [raw.keyEnv], dataPolicy: raw.dataPolicy as DataLevel, quotaTimezone,
    ...(raw.budget !== undefined ? { budget: budget(raw.budget, `${path}.budget`, quotaTimezone) } : {}),
  }
}

function budget(value: unknown, path: string, fallbackTimezone: string): BudgetSpec {
  const raw = fields(value, path, ['monthlyUsd', 'dailyUsd', 'reserveUsd', 'ampleMarginUsd', 'pace', 'timezone'])
  return {
    monthlyUsd: num(raw.monthlyUsd, `${path}.monthlyUsd`),
    ...(raw.dailyUsd !== undefined ? { dailyUsd: num(raw.dailyUsd, `${path}.dailyUsd`) } : {}),
    reserveUsd: num(raw.reserveUsd, `${path}.reserveUsd`, 0),
    ampleMarginUsd: num(raw.ampleMarginUsd, `${path}.ampleMarginUsd`, 0.5),
    pace: bool(raw.pace, `${path}.pace`, false),
    timezone: timezone(raw.timezone, `${path}.timezone`, fallbackTimezone),
  }
}

function prices(value: unknown, path: string): PriceEntry[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error(`${path} 必须是数组。`)
  const list = value.map((item, index) => {
    const at = `${path}[${index}]`
    const raw = fields(item, at, ['from', 'input', 'cached', 'output'])
    // YAML turns an unquoted 2026-01-01 into a Date.
    const from = raw.from instanceof Date ? raw.from.toISOString().slice(0, 10) : raw.from
    if (typeof from !== 'string' || !DATE.test(from)) throw new Error(`${at}.from 必须是 YYYY-MM-DD。`)
    return { from, input: num(raw.input, `${at}.input`), cached: num(raw.cached, `${at}.cached`), output: num(raw.output, `${at}.output`) }
  })
  return list.sort((a, b) => a.from.localeCompare(b.from))
}

function model(id: string, value: unknown, providers: Record<string, ProviderSpec>): ModelSpec {
  const path = `llm.models.${id}`
  const raw = fields(value, path, ['provider', 'model', 'thinking', 'thinkingTokens', 'tools', 'images', 'dailyRequests', 'price'])
  const owner = typeof raw.provider === 'string' ? providers[raw.provider] : undefined
  if (!owner) throw new Error(`${path}.provider 必须是 llm.providers 中的名字。`)
  if (typeof raw.model !== 'string' || !MODEL_NAME_PATTERN.test(raw.model)) throw new Error(`${path}.model 模型名格式无效。`)
  const thinking = raw.thinking === undefined ? 'off' : String(raw.thinking)
  if (owner.protocol === 'anthropic' && thinking !== 'off') throw new Error(`${path}.thinking：anthropic 协议只支持 off。`)
  if (owner.protocol === 'gemini' && !GEMINI_THINKING.includes(thinking)) throw new Error(`${path}.thinking 只能是 ${GEMINI_THINKING.join('、')}。`)
  const thinkingError = owner.protocol === 'gemini' ? geminiThinkingError(raw.model, thinking) : undefined
  if (thinkingError) throw new Error(`${path}.thinking：${thinkingError}`)
  const tools = bool(raw.tools, `${path}.tools`, false)
  if (tools && owner.protocol !== 'anthropic') throw new Error(`${path}.tools：目前只有 anthropic 协议支持工具。`)
  return {
    id, provider: owner, model: raw.model, thinking,
    thinkingTokens: num(raw.thinkingTokens, `${path}.thinkingTokens`, 1024, true),
    tools, images: bool(raw.images, `${path}.images`, false),
    ...(raw.dailyRequests !== undefined ? { dailyRequests: num(raw.dailyRequests, `${path}.dailyRequests`, undefined, true) } : {}),
    prices: prices(raw.price, `${path}.price`),
  }
}

function chain(category: CallCategory, value: unknown, models: Record<string, ModelSpec>): Candidate[] {
  const path = `llm.routes.${category}`
  if (!Array.isArray(value) || !value.length) throw new Error(`${path} 必须是非空数组。`)
  return value.map((item, index) => {
    const raw = typeof item === 'string' ? { model: item } : fields(item, `${path}[${index}]`, ['model', 'when'])
    if (typeof raw.model !== 'string' || !models[raw.model]) throw new Error(`${path}[${index}] 必须是 llm.models 中的名字。`)
    if (raw.when !== undefined && raw.when !== 'ample' && raw.when !== 'surplus') throw new Error(`${path}[${index}].when 只能是 ample 或 surplus。`)
    return { model: raw.model, ...(raw.when ? { when: raw.when as Candidate['when'] } : {}) }
  })
}

const isChat = (category: CallCategory) => category === 'owner-chat' || category === 'visitor-chat'

/**
 * The single parsed routing config read by the narrator, startup checks, /route and doctor.
 * Without an llm section it reproduces the pre-stage-12 single model per task.
 */
export function resolveRouting(input: unknown, legacy: LegacyModelSettings, storyTimezone: string): Routing {
  if (input === undefined || input === null) return legacyRouting(legacy, storyTimezone)
  const raw = fields(input, 'llm', ['providers', 'models', 'routes', 'turn'])
  const providers: Record<string, ProviderSpec> = {}
  for (const [id, value] of Object.entries(fields(raw.providers, 'llm.providers', Object.keys(isObj(raw.providers) ? raw.providers : {})))) {
    if (!ID.test(id)) throw new Error(`llm.providers 的名字只能用小写字母、数字和短横线：${id}`)
    providers[id] = provider(id, value, storyTimezone)
  }
  const models: Record<string, ModelSpec> = {}
  for (const [id, value] of Object.entries(fields(raw.models, 'llm.models', Object.keys(isObj(raw.models) ? raw.models : {})))) {
    if (!ID.test(id)) throw new Error(`llm.models 的名字只能用小写字母、数字和短横线：${id}`)
    models[id] = model(id, value, providers)
  }
  if (!Object.keys(models).length) throw new Error('llm.models 不能为空。')
  const routesRaw = fields(raw.routes, 'llm.routes', CALL_CATEGORIES)
  const routes = Object.fromEntries(CALL_CATEGORIES.map(category => {
    if (routesRaw[category] === undefined) throw new Error(`llm.routes 缺少 ${category}。`)
    return [category, chain(category, routesRaw[category], models)]
  })) as Routing['routes']
  const turnRaw = raw.turn === undefined ? {} : fields(raw.turn, 'llm.turn', ['deadlineSeconds', 'maxRequests', 'attemptSeconds'])
  const deadlines = turnRaw.deadlineSeconds === undefined ? { 'owner-chat': 90, 'visitor-chat': 60 }
    : Object.fromEntries(Object.entries(fields(turnRaw.deadlineSeconds, 'llm.turn.deadlineSeconds', CALL_CATEGORIES))
      .map(([key, value]) => [key, num(value, `llm.turn.deadlineSeconds.${key}`, undefined, true)]))
  return {
    source: 'llm', models, routes,
    vision: CALL_CATEGORIES.filter(isChat).some(category => routes[category].some(candidate => models[candidate.model].images)),
    turn: {
      deadlineSeconds: deadlines, maxRequests: num(turnRaw.maxRequests, 'llm.turn.maxRequests', 6, true),
      attemptSeconds: Math.max(5, num(turnRaw.attemptSeconds, 'llm.turn.attemptSeconds', 25, true)),
    },
  }
}

function legacyRouting(legacy: LegacyModelSettings, storyTimezone: string): Routing {
  const provider: ProviderSpec = {
    id: 'env', protocol: 'anthropic', baseUrl: legacy.baseUrl?.trim() || DEFAULT_ANTHROPIC_BASE_URL,
    // LLM_API_KEY wins; ANTHROPIC_API_KEY is kept so existing deployments keep working.
    keyEnv: ['LLM_API_KEY', 'ANTHROPIC_API_KEY'], dataPolicy: 'private', quotaTimezone: storyTimezone,
  }
  const models: Record<string, ModelSpec> = {}
  // One entry per distinct model name, so /route probe does not ask the same model twice.
  const add = (name: string) => {
    const found = Object.values(models).find(spec => spec.model === name)
    if (found) return found.id
    const id = Object.keys(models).length ? `env-${Object.keys(models).length + 1}` : 'env'
    models[id] = { id, provider, model: name, thinking: 'off', thinkingTokens: 0, tools: true, images: legacy.vision, prices: [] }
    return id
  }
  const main = add(legacy.model)
  const compaction = add(legacy.compactionModel?.trim() || legacy.model)
  const alter = add(legacy.alterModel?.trim() || legacy.model)
  const one = (id: string) => [{ model: id }]
  return {
    source: 'env', models, vision: legacy.vision,
    routes: { 'owner-chat': one(main), 'visitor-chat': one(main), background: one(main), memory: one(compaction), 'public-aux': one(main) },
    legacy: { narrative: main, compaction, alter, name: main },
  }
}

/** Environment variable names whose keys are missing for providers some route uses. */
export function missingKeyEnv(routing: Routing, env: NodeJS.ProcessEnv = process.env) {
  const used = new Set(Object.values(routing.routes).flat().map(candidate => routing.models[candidate.model].provider))
  if (routing.legacy) for (const id of Object.values(routing.legacy)) used.add(routing.models[id].provider)
  return [...used].filter(provider => !provider.keyEnv.some(name => env[name]?.trim())).map(provider => provider.keyEnv[0])
}

export function providerKey(provider: ProviderSpec, env: NodeJS.ProcessEnv = process.env) {
  for (const name of provider.keyEnv) {
    const value = env[name]?.trim()
    if (value) return value
  }
  return ''
}
