import { localDate, type UsageLedger } from './usage'
import { dataLevelRank, LlmError, type BudgetSpec, type CallCategory, type CallTag, type Candidate, type LlmRequest, type ModelSpec, type ProviderSpec, type Routing } from './types'

/** runtime_meta access; synchronous, so a check and the write that claims it happen in one tick. */
export interface MetaStore {
  getMeta(key: string): string | undefined
  setMeta(key: string, value: string): void
}

export interface Reservation { provider: string; id: number; usd: number; day: string }
export interface ModelPick { spec: ModelSpec; reservation?: Reservation }

const MINUTE = 60_000
/** A per-minute 429 without a hint waits this long. */
const RATE_LIMIT_MS = MINUTE
/** Consecutive 5xx/network failures before a cooldown, its first length and its ceiling (roadmap 12.7). */
const FAILURE_THRESHOLD = 3
const FAILURE_COOLDOWN_MS = 5 * MINUTE
const FAILURE_COOLDOWN_MAX_MS = 60 * MINUTE
const ALERT_INTERVAL_MS = 60 * MINUTE

/**
 * The least sensitive data level a category's calls carry. /route pin refuses a model below it; each call is still
 * checked against its own level (S18), so a pinned model never receives more than its dataPolicy allows.
 */
export const CATEGORY_MIN_LEVEL: Record<CallCategory, CallTag['dataLevel']> = {
  'owner-chat': 'private', 'visitor-chat': 'session', background: 'private', memory: 'private', 'public-aux': 'public',
}

const dayKey = (now: number, timezone: string) => localDate(new Date(now), timezone)
const monthKey = (now: number, timezone: string) => dayKey(now, timezone).slice(0, 7)

/** First instant whose local day (or month) differs from now's: coarse steps, then finer ones. */
export function nextBoundary(now: number, timezone: string, unit: 'day' | 'month') {
  const key = (at: number) => unit === 'day' ? dayKey(at, timezone) : monthKey(at, timezone)
  const start = key(now)
  let at = now
  for (const step of unit === 'month' ? [86_400_000, 3_600_000, MINUTE] : [3_600_000, MINUTE]) {
    while (key(at + step) === start) at += step
  }
  return at + MINUTE
}

/** Conservative cost of one request: about two characters per input token, the full output allowance. */
export function estimateUsd(spec: ModelSpec, request: Pick<LlmRequest, 'system' | 'messages' | 'tools' | 'maxTokens'>, now: number) {
  const day = new Date(now).toISOString().slice(0, 10)
  const price = [...spec.prices].reverse().find(entry => entry.from <= day)
  if (!price) return 0
  const chars = JSON.stringify([request.system, request.messages, request.tools ?? []]).length
  const output = request.maxTokens + (spec.thinking === 'off' ? 0 : spec.thinkingTokens)
  return (Math.ceil(chars / 2) * price.input + output * price.output) / 1_000_000
}

interface Spent { month: string; usd: number; days: Map<string, number> }

/**
 * Which candidate may take a request right now (roadmap 12.5–12.7): cooldowns and disabled models in memory,
 * free daily quotas in runtime_meta, paid budgets from the usage ledger plus in-flight reservations.
 * Checks and claims are synchronous, so two concurrent turns cannot both take the last slot or the last cent.
 */
export class RouteGovernor {
  private cooldowns = new Map<string, { until: number; reason: string }>()
  private disabled = new Map<string, string>()
  private failures = new Map<string, number>()
  private spent = new Map<string, Spent>()
  private inflight = new Map<string, Map<number, { usd: number; day: string }>>()
  private nextId = 1
  private alerted = new Map<string, number>()
  /** /route pin, in memory only. */
  readonly pins = new Map<CallCategory, string>()
  onAlert?: (message: string) => void

  constructor(private routing: Routing, private meta: MetaStore, private ledger?: UsageLedger) {}

  private budgeted() {
    return [...new Set(Object.values(this.routing.models).map(spec => spec.provider))].filter(provider => provider.budget)
  }

  /** Loads this month's settled spend per budgeted provider from the ledger once per month (and after /route spend). */
  async refresh(now = Date.now()) {
    for (const provider of this.budgeted()) {
      const budget = provider.budget!
      const month = monthKey(now, budget.timezone)
      if (this.spent.get(provider.id)?.month === month) continue
      const baseline = this.baseline(provider.id, month)
      const rows = this.ledger ? await this.ledger.since(new Date(baseline ? Date.parse(baseline.at) : now - 32 * 86_400_000)) : []
      // Another refresh may have finished while this one waited.
      if (this.spent.get(provider.id)?.month === month) continue
      const spent: Spent = { month, usd: baseline?.usd ?? 0, days: new Map() }
      for (const row of rows) {
        const at = Date.parse(row.sentAt)
        if (row.provider !== provider.id || monthKey(at, budget.timezone) !== month || (baseline && at <= Date.parse(baseline.at))) continue
        this.add(spent, dayKey(at, budget.timezone), row.costUsd || 0)
      }
      this.spent.set(provider.id, spent)
    }
  }

  private add(spent: Spent, day: string, usd: number) {
    spent.usd += usd
    spent.days.set(day, (spent.days.get(day) ?? 0) + usd)
  }

  private baseline(provider: string, month: string): { usd: number; at: string } | undefined {
    try {
      const value = JSON.parse(this.meta.getMeta(`route.spend.${provider}`) ?? 'null')
      return value?.month === month && typeof value.usd === 'number' ? value : undefined
    } catch { return undefined }
  }

  /** /route spend: the real bill so far this period; later requests add on top (roadmap 12.6). */
  setBaseline(provider: ProviderSpec, usd: number, now = Date.now()) {
    const month = monthKey(now, provider.budget!.timezone)
    this.meta.setMeta(`route.spend.${provider.id}`, JSON.stringify({ usd, at: new Date(now).toISOString(), month }))
    this.spent.delete(provider.id)
  }

  /** The budget picture /route shows. Call refresh() first. */
  budgetStatus(provider: ProviderSpec, now = Date.now()) {
    const budget = provider.budget
    if (!budget) return undefined
    const spent = this.spentFor(provider, now)
    const inflight = [...(this.inflight.get(provider.id)?.values() ?? [])].reduce((sum, item) => sum + item.usd, 0)
    return {
      settled: spent.usd, inflight, cap: Math.max(0, budget.monthlyUsd - budget.reserveUsd), pace: this.paceLine(budget, now),
      today: spent.days.get(dayKey(now, budget.timezone)) ?? 0, dailyUsd: budget.dailyUsd,
    }
  }

  private spentFor(provider: ProviderSpec, now: number): Spent {
    const month = monthKey(now, provider.budget!.timezone)
    const spent = this.spent.get(provider.id)
    if (spent?.month === month) return spent
    // Not loaded yet (or a new month began): a stand-in that is never cached, so refresh() still loads the ledger.
    // Caching it would make refresh() skip the month and the budget would start again from zero.
    return { month, usd: this.baseline(provider.id, month)?.usd ?? 0, days: new Map() }
  }

  private loaded(provider: ProviderSpec, now: number) {
    return this.spent.get(provider.id)?.month === monthKey(now, provider.budget!.timezone)
  }

  /** (cap) × (day of month) / (days in month): the evenly spread allowance, one day ahead (roadmap 12.6). */
  private paceLine(budget: BudgetSpec, now: number) {
    const cap = Math.max(0, budget.monthlyUsd - budget.reserveUsd)
    if (!budget.pace) return cap
    const [year, month, day] = dayKey(now, budget.timezone).split('-').map(Number)
    const days = new Date(Date.UTC(year, month, 0)).getUTCDate()
    return cap * day / days
  }

  /**
   * The first candidate that may take this request, with its quota slot and budget reservation already claimed.
   * Returns retryAt (or 0 when nothing will free up by itself) when none can.
   */
  pick(candidates: Array<{ spec: ModelSpec; when?: Candidate['when'] }>, request: LlmRequest, now = Date.now()): ModelPick | { retryAt: number } {
    let retryAt = 0
    for (const { spec, when } of candidates) {
      const blocked = this.blocked(spec, now)
      if (blocked !== undefined) { if (blocked) retryAt = retryAt ? Math.min(retryAt, blocked) : blocked; continue }
      const est = estimateUsd(spec, request, now)
      const budget = this.budgetBlock(spec.provider, est, when, now, false)
      if (budget !== undefined) { if (budget) retryAt = retryAt ? Math.min(retryAt, budget) : budget; continue }
      const quota = this.freeQuotaBlock(spec, now)
      if (quota !== undefined) { retryAt = retryAt ? Math.min(retryAt, quota) : quota; continue }
      this.takeFreeQuota(spec, now)
      return { spec, reservation: this.reserve(spec.provider, est, now) }
    }
    return { retryAt }
  }

  /** Without claiming anything: whether pick() would find a candidate now (est 0), and if not, when one frees up. */
  peek(candidates: Array<{ spec: ModelSpec; when?: Candidate['when'] }>, now = Date.now()) {
    let retryAt = 0
    for (const { spec, when } of candidates) {
      const block = this.blocked(spec, now) ?? this.budgetBlock(spec.provider, 0, when, now, false) ?? this.freeQuotaBlock(spec, now)
      if (block === undefined) return { ok: true as const }
      if (block) retryAt = retryAt ? Math.min(retryAt, block) : block
    }
    return { ok: false as const, retryAt }
  }

  /**
   * A request to a model already chosen (later tool-loop requests, /route probe): it does not switch, so only the
   * hard cap stops it; the free slot is counted, not checked, since the provider enforces it anyway.
   */
  claimFixed(spec: ModelSpec, request: LlmRequest, probe: boolean, now = Date.now()): Reservation | undefined {
    const est = estimateUsd(spec, request, now)
    if (this.budgetBlock(spec.provider, est, undefined, now, probe) !== undefined) {
      throw new LlmError('该模型的预算上限已到，本请求不发送。', 'unavailable')
    }
    this.takeFreeQuota(spec, now)
    return this.reserve(spec.provider, est, now)
  }

  /** undefined = usable; a time = cooling down until then; 0 = disabled until /route probe passes. */
  private blocked(spec: ModelSpec, now: number): number | undefined {
    if (this.disabled.has(`model:${spec.id}`) || this.disabled.has(`provider:${spec.provider.id}`)) return 0
    if (spec.provider.budget?.monthlyUsd === 0) return 0
    const until = Math.max(this.cooldowns.get(`model:${spec.id}`)?.until ?? 0, this.cooldowns.get(`provider:${spec.provider.id}`)?.until ?? 0)
    return until > now ? until : undefined
  }

  private budgetBlock(provider: ProviderSpec, est: number, when: Candidate['when'], now: number, probe: boolean): number | undefined {
    const budget = provider.budget
    if (!budget) return undefined
    if (budget.monthlyUsd <= 0) return 0
    const spent = this.spentFor(provider, now)
    const inflight = [...(this.inflight.get(provider.id)?.values() ?? [])]
    const total = spent.usd + inflight.reduce((sum, item) => sum + item.usd, 0) + est
    const limit = probe ? budget.monthlyUsd : budget.monthlyUsd - budget.reserveUsd
    if (total > limit) return nextBoundary(now, budget.timezone, 'month')
    if (probe) return undefined
    const day = dayKey(now, budget.timezone)
    if (budget.dailyUsd !== undefined) {
      const today = (spent.days.get(day) ?? 0) + inflight.filter(item => item.day === day).reduce((sum, item) => sum + item.usd, 0) + est
      if (today > budget.dailyUsd) return nextBoundary(now, budget.timezone, 'day')
    }
    if (when) {
      const line = this.paceLine(budget, now) - (when === 'ample' ? budget.ampleMarginUsd : 0)
      if (total >= line) return nextBoundary(now, budget.timezone, 'day')
    }
    return undefined
  }

  private freeKey(spec: ModelSpec) { return `route.free.${spec.provider.id}.${spec.id}` }

  /** Today's count for a model with dailyRequests, by the provider's quota day (Pacific for Gemini). */
  freeUsed(spec: ModelSpec, now = Date.now()) {
    try {
      const value = JSON.parse(this.meta.getMeta(this.freeKey(spec)) ?? 'null')
      return value?.date === dayKey(now, spec.provider.quotaTimezone) ? Number(value.count) || 0 : 0
    } catch { return 0 }
  }

  private freeQuotaBlock(spec: ModelSpec, now: number) {
    if (spec.dailyRequests === undefined || this.freeUsed(spec, now) < spec.dailyRequests) return undefined
    return nextBoundary(now, spec.provider.quotaTimezone, 'day')
  }

  /** Failed requests count too (roadmap 12.7). */
  private takeFreeQuota(spec: ModelSpec, now: number) {
    if (spec.dailyRequests === undefined) return
    this.meta.setMeta(this.freeKey(spec), JSON.stringify({ date: dayKey(now, spec.provider.quotaTimezone), count: this.freeUsed(spec, now) + 1 }))
  }

  private reserve(provider: ProviderSpec, usd: number, now: number): Reservation | undefined {
    if (!provider.budget) return undefined
    const id = this.nextId++, day = dayKey(now, provider.budget.timezone)
    const map = this.inflight.get(provider.id) ?? new Map()
    map.set(id, { usd, day })
    this.inflight.set(provider.id, map)
    return { provider: provider.id, id, usd, day }
  }

  /** Replaces the reservation with what the request actually cost (the reserved amount when it is unknown). */
  settle(spec: ModelSpec, reservation: Reservation | undefined, usd: number, sentAt: number) {
    if (reservation) this.inflight.get(reservation.provider)?.delete(reservation.id)
    const budget = spec.provider.budget
    if (!budget) return
    // Not loaded: the ledger row written right after this is what refresh() will count.
    if (!this.loaded(spec.provider, sentAt)) return
    this.add(this.spentFor(spec.provider, sentAt), dayKey(sentAt, budget.timezone), usd)
  }

  succeeded(spec: ModelSpec) { this.failures.delete(spec.id) }

  /** Cooldown or disable by the scope the error names (roadmap 12.7). */
  failed(spec: ModelSpec, error: unknown, now = Date.now()) {
    if (!(error instanceof LlmError)) return
    const provider = spec.provider
    switch (error.kind) {
      case 'rate-limit':
        if (error.limitScope === 'spend') {
          const until = nextBoundary(now, provider.budget?.timezone ?? provider.quotaTimezone, 'month')
          this.cooldowns.set(`provider:${provider.id}`, { until, reason: '消费上限' })
          this.alert(`spend:${provider.id}`, `⚠️ 模型服务 ${provider.id} 碰到了消费上限，到下个账期前不再使用它。`)
        } else if (error.limitScope === 'daily') {
          this.cooldowns.set(`model:${spec.id}`, { until: nextBoundary(now, provider.quotaTimezone, 'day'), reason: '每日额度用完' })
        } else {
          this.cooldowns.set(`model:${spec.id}`, { until: now + (error.retryAfterMs ?? RATE_LIMIT_MS), reason: '请求过快（429）' })
        }
        return
      case 'server': case 'network': case 'http': {
        const count = (this.failures.get(spec.id) ?? 0) + 1
        this.failures.set(spec.id, count)
        if (count >= FAILURE_THRESHOLD) {
          const length = Math.min(FAILURE_COOLDOWN_MAX_MS, FAILURE_COOLDOWN_MS * 2 ** (count - FAILURE_THRESHOLD))
          this.cooldowns.set(`model:${spec.id}`, { until: now + length, reason: `连续失败 ${count} 次` })
        }
        return
      }
      case 'bad-request':
        this.disabled.set(`model:${spec.id}`, `参数被拒或模型不存在（HTTP ${error.status ?? ''}）`)
        return
      case 'auth':
        this.disabled.set(`provider:${provider.id}`, `密钥无效或无权限（HTTP ${error.status ?? ''}）`)
        this.alert(`auth:${provider.id}`, `⚠️ 模型服务 ${provider.id} 的密钥无效或没有权限（${provider.keyEnv[0]}），已停用；改好后用 /route probe 恢复。`)
        return
    }
  }

  /** A passing /route probe brings a model (and its provider) back. */
  restored(spec: ModelSpec) {
    this.disabled.delete(`model:${spec.id}`)
    this.disabled.delete(`provider:${spec.provider.id}`)
    this.cooldowns.delete(`model:${spec.id}`)
    this.failures.delete(spec.id)
  }

  /** Why a model is out right now, for /route. */
  state(spec: ModelSpec, now = Date.now()) {
    const disabled = this.disabled.get(`model:${spec.id}`) ?? this.disabled.get(`provider:${spec.provider.id}`)
    const cooldown = [this.cooldowns.get(`model:${spec.id}`), this.cooldowns.get(`provider:${spec.provider.id}`)]
      .filter((item): item is { until: number; reason: string } => !!item && item.until > now)
      .sort((a, b) => b.until - a.until)[0]
    return { disabled, cooldown, failures: this.failures.get(spec.id) ?? 0 }
  }

  /** At most once an hour per key; the service relays it to the owner's chat. */
  alert(key: string, message: string, now = Date.now()) {
    if (now - (this.alerted.get(key) ?? 0) < ALERT_INTERVAL_MS) return
    this.alerted.set(key, now)
    this.onAlert?.(message)
  }

  /** S18 on pin: the model must be able to receive the category's most sensitive requests. */
  pin(category: CallCategory, modelId: string | undefined) {
    if (!modelId) { this.pins.delete(category); return }
    const spec = this.routing.models[modelId]
    if (!spec) throw new Error(`没有名为 ${modelId} 的模型。`)
    if (dataLevelRank(spec.provider.dataPolicy) < dataLevelRank(CATEGORY_MIN_LEVEL[category])) {
      throw new Error(`${modelId} 只能接收 ${spec.provider.dataPolicy} 级别的数据，不能固定给 ${category}。`)
    }
    this.pins.set(category, modelId)
  }
}
