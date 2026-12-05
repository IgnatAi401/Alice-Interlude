import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Logger, Runtime } from '../runtime'
import { anthropicBody, sendAnthropic } from './anthropic'
import { providerKey } from './config'
import { geminiBody, sendGemini } from './gemini'
import { parseJsonResponse } from './json'
import { localDate, requestCost, type UsageLedger, type UsageRow } from './usage'
import { RouteGovernor, type MetaStore, type Reservation } from './governor'
import { dataLevelRank, LlmError, type CallTag, type Candidate, type LlmRequest, type LlmResponse, type ModelSpec, type NormalizedUsage, type Routing } from './types'

export interface ProbeResult { model: string; at: Date; ok: boolean; detail: string; configError: boolean }

const ZERO: NormalizedUsage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0 }

/** Errors worth another candidate: the same body may well succeed elsewhere. Refusals are never retried elsewhere. */
const SWITCHABLE = new Set(['network', 'rate-limit', 'auth', 'bad-request', 'server', 'http'])
/** Second-layer failures (roadmap 12.5): another candidate is tried once per turn, sharing the visible-reply recovery. */
const OUTPUT_FAILURES = new Set(['truncated', 'invalid-output'])
const CHAT = new Set(['owner-chat', 'visitor-chat'])
/** Calls that fail in a row (after trying the whole chain) before the owner is told (roadmap 阶段 6). */
const CONSECUTIVE_FAILURE_ALERT = 3

const hasImages = (request: LlmRequest) => request.messages.some(message =>
  message.content.some(block => (block as { type?: string })?.type === 'image'))

interface TurnState { deadline: number; requests: number; outputRetryUsed: boolean; created: number }

/** In-memory meta store for callers without a database (offline scripts). */
function memoryMeta(): MetaStore {
  const map = new Map<string, string>()
  return { getMeta: key => map.get(key), setMeta: (key, value) => { map.set(key, value) } }
}

/**
 * Sends protocol-neutral requests to the model the routing picks (roadmap 12.4, 12.5).
 * llm mode walks the category's chain through the RouteGovernor (cooldowns, free quotas, budgets, pins) under one
 * execution budget per turn; env mode keeps the single model per task. Every HTTP request is booked.
 */
export class LlmClient {
  private readonly logger?: Logger
  private dumpCount = 0
  readonly probes = new Map<string, ProbeResult>()
  readonly lastErrors = new Map<string, { at: Date; message: string }>()
  readonly governor: RouteGovernor
  private turns = new Map<string, TurnState>()
  private consecutiveFailures = 0

  constructor(
    private ctx: Pick<Runtime, 'http' | 'logger'>,
    readonly routing: Routing,
    private options: { ledger?: UsageLedger; meta?: MetaStore; dumpRequestsDir?: string; silentLogs?: boolean } = {},
  ) {
    if (!options.silentLogs) this.logger = ctx.logger('interlude')
    this.governor = new RouteGovernor(routing, options.meta ?? memoryMeta(), options.ledger)
  }

  private get llmMode() { return this.routing.source === 'llm' }

  /**
   * env mode keeps the per-task model. llm mode lists the chain (or the /route pin) filtered to providers that may
   * receive this data level (S18) and models with the needed capabilities; the governor decides the rest per attempt.
   */
  candidates(tag: CallTag, request: Pick<LlmRequest, 'tools' | 'messages'>): Array<{ spec: ModelSpec; when?: Candidate['when'] }> {
    if (this.routing.legacy && tag.task !== 'probe') return [{ spec: this.routing.models[this.routing.legacy[tag.task]] }]
    const needsTools = !!request.tools?.length, needsImages = hasImages(request as LlmRequest)
    const pinned = this.governor.pins.get(tag.category)
    const chain: Candidate[] = pinned ? [{ model: pinned }] : this.routing.routes[tag.category]
    return chain.map(candidate => ({ spec: this.routing.models[candidate.model], when: candidate.when }))
      .filter(({ spec }) => dataLevelRank(spec.provider.dataPolicy) >= dataLevelRank(tag.dataLevel)
        && !(needsTools && !spec.tools || needsImages && !spec.images))
  }

  /** The model a call would get now, without claiming anything (for /route). */
  select(tag: CallTag, request: LlmRequest): ModelSpec {
    const list = this.candidates(tag, request)
    const spec = this.llmMode ? list.find(item => this.governor.peek([item]).ok)?.spec : list[0]?.spec
    if (!spec) throw new LlmError(`没有可用的模型（类别 ${tag.category}，数据级别 ${tag.dataLevel}）。`, 'unsupported')
    return spec
  }

  /** Whether a chat of this kind could be served now; retryAt when it could not (roadmap 12.5, model_unavailable). */
  async availability(category: CallTag['category'], dataLevel: CallTag['dataLevel']) {
    if (!this.llmMode) return { ok: true as const }
    await this.governor.refresh()
    const result = this.governor.peek(this.candidates({ category, dataLevel, task: 'narrative' }, { messages: [] }))
    if (!result.ok && CHAT.has(category)) this.governor.alert(`unavailable:${category}`, `⚠️ ${category} 的候选模型目前全部不可用（冷却、额度或预算），访客会收到“稍后再来”。/route 查看详情。`)
    return result
  }

  /** One execution budget per turn id (roadmap 12.5). Calls without a turn id get a per-call deadline. */
  private turnState(tag: CallTag, request: LlmRequest): TurnState | undefined {
    if (!this.llmMode || !tag.turnId) return undefined
    const now = Date.now()
    let state = this.turns.get(tag.turnId)
    if (!state) {
      for (const [id, old] of this.turns) if (now - old.created > 15 * 60_000) this.turns.delete(id)
      state = { deadline: now + this.deadlineMs(tag, request), requests: 0, outputRetryUsed: false, created: now }
      this.turns.set(tag.turnId, state)
    }
    return state
  }

  private deadlineMs(tag: CallTag, request: LlmRequest) {
    return (this.routing.turn?.deadlineSeconds[tag.category] ?? request.timeout / 1000) * 1000
  }

  /**
   * The output retry of a turn (roadmap 12.5): one per turn, shared between an unusable answer here and the
   * service's visible-reply recovery. False once used; true for env mode and calls without a turn.
   */
  consumeOutputRetry(turnId?: string) {
    const state = turnId ? this.turns.get(turnId) : undefined
    if (!state) return true
    if (state.outputRetryUsed) return false
    state.outputRetryUsed = true
    return true
  }

  /**
   * Same request body down the chain until one answers (roadmap 12.5). Transport failures move on; an unusable
   * answer (accept throws, or truncation) moves on once per turn; refusals end the call. While another candidate
   * is left one attempt waits at most turn.attemptSeconds, and everything stays within the turn's deadline.
   * onPick reports the model that answered, so a tool loop can stay on it.
   */
  async send(tag: CallTag, request: LlmRequest, onPick?: (spec: ModelSpec) => void, accept?: (response: LlmResponse) => void): Promise<LlmResponse> {
    try {
      const response = await this.sendChain(tag, request, onPick, accept)
      this.consecutiveFailures = 0
      return response
    } catch (error) {
      this.noteFailure(error)
      throw error
    }
  }

  /**
   * Counts calls that failed for the model's sake. "Nothing available" has its own alert, and an exhausted or
   * cancelled turn, a refused data level or a content refusal says nothing about the models being healthy or not.
   */
  private noteFailure(error: unknown) {
    const kind = error instanceof LlmError ? error.kind : 'error'
    if (['unavailable', 'turn-budget', 'unsupported', 'refusal'].includes(kind)) return
    if (++this.consecutiveFailures < CONSECUTIVE_FAILURE_ALERT) return
    this.governor.alert('consecutive-failures', `⚠️ 模型请求已连续失败 ${this.consecutiveFailures} 次（最近一次：${kind}），回复可能中断。/route 查看各模型最近错误。`)
  }

  private async sendChain(tag: CallTag, request: LlmRequest, onPick?: (spec: ModelSpec) => void, accept?: (response: LlmResponse) => void): Promise<LlmResponse> {
    if (!this.llmMode) {
      const [{ spec }] = this.candidates(tag, request)
      const response = await this.sendTo(spec, tag, request)
      accept?.(response)
      onPick?.(spec)
      return response
    }
    await this.governor.refresh()
    const chain = this.candidates(tag, request)
    if (!chain.length) throw new LlmError(`没有可用的模型（类别 ${tag.category}，数据级别 ${tag.dataLevel}）。`, 'unsupported')
    const state = this.turnState(tag, request)
    const deadline = state?.deadline ?? Date.now() + this.deadlineMs(tag, request)
    const attemptMs = (this.routing.turn?.attemptSeconds ?? 25) * 1000
    const tried = new Set<string>()
    let lastError: unknown, localOutputRetry = true
    for (;;) {
      const remaining = deadline - Date.now()
      if (tried.size && remaining < 3_000) break
      const left = chain.filter(item => !tried.has(item.spec.id))
      if (!left.length) break
      const pick = this.governor.pick(left, request)
      if (!('spec' in pick)) {
        if (!tried.size) {
          if (CHAT.has(tag.category)) this.governor.alert(`unavailable:${tag.category}`, `⚠️ ${tag.category} 的候选模型目前全部不可用（冷却、额度或预算）。/route 查看详情。`)
          throw new LlmError('目前没有可用的模型（冷却、额度或预算）。', 'unavailable', undefined, undefined, undefined, pick.retryAt || undefined)
        }
        break
      }
      const { spec, reservation } = pick
      tried.add(spec.id)
      const more = chain.some(item => !tried.has(item.spec.id))
      const timeout = Math.max(1_000, Math.min(request.timeout, remaining, more ? attemptMs : Infinity))
      try {
        const response = await this.sendTo(spec, tag, { ...request, timeout }, reservation, true)
        try { accept?.(response) } catch (error) {
          throw new LlmError(`模型输出不可用：${error instanceof Error ? error.message : String(error)}`, 'invalid-output')
        }
        onPick?.(spec)
        return response
      } catch (error) {
        lastError = error
        const kind = error instanceof LlmError ? error.kind : ''
        if (OUTPUT_FAILURES.has(kind)) {
          const retry = state ? this.consumeOutputRetry(tag.turnId) : localOutputRetry
          localOutputRetry = false
          if (!more || !retry) throw error
        } else if (!SWITCHABLE.has(kind)) throw error
        if (more) this.logger?.warn('模型请求失败，换下一个候选 模型=%s 错误=%s 类别=%s', spec.id, kind, tag.category)
      }
    }
    throw lastError ?? new LlmError('目前没有可用的模型。', 'unavailable')
  }

  /**
   * One physical request to a chosen model. Checks the turn budget (deadline, count, cancellation) first; without a
   * reservation from pick() (later tool-loop requests, probe) it claims one that only the hard cap can refuse.
   */
  async sendTo(spec: ModelSpec, tag: CallTag, request: LlmRequest, reservation?: Reservation, claimed = false): Promise<LlmResponse> {
    // S18 also holds for direct sends such as /route probe and pinned or fixed tool-loop models.
    if (dataLevelRank(spec.provider.dataPolicy) < dataLevelRank(tag.dataLevel)) throw new LlmError('该模型不能接收这一数据级别的请求。', 'unsupported')
    const state = this.turnState(tag, request)
    const release = () => { if (reservation) this.governor.settle(spec, reservation, 0, Date.now()) }
    if (tag.cancelled?.()) { release(); throw new LlmError('回合已作废，不再发送请求。', 'turn-budget') }
    if (state && (Date.now() > state.deadline - 1_000 || state.requests >= (this.routing.turn?.maxRequests ?? 6))) {
      release()
      throw new LlmError('本回合的时间或请求次数已用完。', 'turn-budget')
    }
    const body = spec.provider.protocol === 'gemini' ? geminiBody(spec, request) : anthropicBody(spec, request)
    const apiKey = providerKey(spec.provider)
    if (!apiKey) { release(); throw new Error(`缺少环境变量 ${spec.provider.keyEnv[0]}。`) }
    if (this.llmMode && !claimed) {
      // Direct sends (probe, tool loop) skip send(); the month's spend must be loaded before the cap is checked.
      await this.governor.refresh()
      reservation = this.governor.claimFixed(spec, request, tag.task === 'probe')
    }
    if (state) {
      state.requests++
      request = { ...request, timeout: Math.max(1_000, Math.min(request.timeout, state.deadline - Date.now())) }
    }
    if (this.options.dumpRequestsDir) {
      // Diagnostic-only copy of the body; headers (and so the key) are never written. A failed write must not
      // stop the request: the reservation and free-quota slot are already claimed and would never be settled.
      const dir = this.options.dumpRequestsDir
      await mkdir(dir, { recursive: true })
        .then(() => writeFile(join(dir, `${Date.now()}-${++this.dumpCount}.json`), JSON.stringify(body, null, 2)))
        .catch(() => this.logger?.warn('请求导出写入失败，照常发送'))
    }
    const sentAt = new Date()
    let usage = ZERO, result = 'ok', failed = false
    try {
      const response = spec.provider.protocol === 'gemini'
        ? await sendGemini(this.ctx, spec, apiKey, body as ReturnType<typeof geminiBody>, request.timeout)
        : await sendAnthropic(this.ctx, spec, apiKey, body as ReturnType<typeof anthropicBody>, request.timeout)
      usage = response.usage
      if (this.llmMode) this.governor.succeeded(spec)
      return response
    } catch (error) {
      failed = true
      result = error instanceof LlmError ? error.kind : 'error'
      usage = (error as { usage?: NormalizedUsage }).usage ?? ZERO
      this.lastErrors.set(spec.id, { at: sentAt, message: error instanceof Error ? error.message : String(error) })
      if (this.llmMode) this.governor.failed(spec, error)
      throw error
    } finally {
      this.logger?.info('模型 token 用量 模型=%s 输入=%d 输出=%d 缓存写入=%d 缓存命中=%d 思考=%d 结果=%s',
        spec.id, usage.input, usage.output, usage.cacheWrite, usage.cacheRead, usage.thinking, result)
      // A timeout or lost connection may still be billed: without usage it is booked at the reserved price, pending a check (roadmap 12.6).
      const unknown = failed && usage === ZERO && result === 'network'
      const cost = unknown ? { costUsd: reservation?.usd ?? 0 } : requestCost(spec, usage, sentAt)
      if (this.llmMode) this.governor.settle(spec, reservation, cost.costUsd, sentAt.getTime())
      await this.book(spec, tag, sentAt, usage, unknown ? 'pending-check' : result, cost)
    }
  }

  private async book(spec: ModelSpec, tag: CallTag, sentAt: Date, usage: NormalizedUsage, result: string, cost: { costUsd: number; priceVersion?: string }) {
    if (!this.options.ledger) return
    const row: UsageRow = {
      requestId: randomUUID(), ...(tag.turnId ? { turnId: tag.turnId } : {}),
      category: tag.category, dataLevel: tag.dataLevel, task: tag.task,
      provider: spec.provider.id, model: spec.id, modelName: spec.model, sentAt: sentAt.toISOString(),
      ...usage, ...cost, result, durationMs: Date.now() - sentAt.getTime(),
    }
    // Bookkeeping must never fail the turn.
    await this.options.ledger.record(row).catch(() => this.logger?.warn('模型用量记账失败'))
  }

  /** A tiny public request to every configured model: checks the name, thinking parameter and JSON output. */
  async probe(): Promise<ProbeResult[]> {
    const request: LlmRequest = {
      system: [{ type: 'text', text: 'Health check. Reply with exactly this JSON object and nothing else: {"ok":true}' }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
      temperature: 0, maxTokens: 32, timeout: 30_000,
    }
    const results = await Promise.all(Object.values(this.routing.models).map(async spec => {
      let result: ProbeResult
      try {
        const response = await this.sendTo(spec, { category: 'public-aux', dataLevel: 'public', task: 'probe' }, request)
        const text = (response.content ?? []).filter(block => block.type === 'text').map(block => String(block.text ?? '')).join('')
        const ok = parseJsonResponse<{ ok?: unknown }>(text, 'probe').ok === true
        // A passing probe is how a disabled model or provider comes back (roadmap 12.7).
        if (ok) this.governor.restored(spec)
        result = { model: spec.id, at: new Date(), ok, detail: ok ? '正常' : 'JSON 内容不对', configError: false }
      } catch (error) {
        const kind = error instanceof LlmError ? error.kind : 'error'
        result = { model: spec.id, at: new Date(), ok: false, detail: error instanceof Error ? error.message : String(error),
          configError: kind === 'bad-request' || kind === 'auth' }
      }
      this.probes.set(spec.id, result)
      return result
    }))
    return results
  }

  /** Today's and this month's booked requests per model, for /route. */
  async usageSummary(now = new Date()) {
    const rows = this.options.ledger ? await this.options.ledger.since(new Date(now.getTime() - 32 * 86_400_000)) : []
    return Object.values(this.routing.models).map(spec => {
      const day = localDate(now, spec.provider.quotaTimezone)
      const monthZone = spec.provider.budget?.timezone ?? spec.provider.quotaTimezone
      const month = localDate(now, monthZone).slice(0, 7)
      const own = rows.filter(row => row.model === spec.id && row.modelName === spec.model && row.provider === spec.provider.id)
      const today = own.filter(row => localDate(new Date(row.sentAt), spec.provider.quotaTimezone) === day)
      const monthRows = own.filter(row => localDate(new Date(row.sentAt), monthZone).startsWith(month))
      return {
        spec, todayRequests: today.length, todayUsd: sum(today), monthUsd: sum(monthRows),
        lastError: this.lastErrors.get(spec.id), probe: this.probes.get(spec.id),
      }
    })
  }
}

const sum = (rows: UsageRow[]) => rows.reduce((total, row) => total + (row.costUsd || 0), 0)
