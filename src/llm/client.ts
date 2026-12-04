import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Logger, Runtime } from '../runtime'
import { anthropicBody, sendAnthropic } from './anthropic'
import { providerKey } from './config'
import { geminiBody, sendGemini } from './gemini'
import { parseJsonResponse } from './json'
import { localDate, requestCost, type UsageLedger, type UsageRow } from './usage'
import { dataLevelRank, LlmError, type CallTag, type LlmRequest, type LlmResponse, type ModelSpec, type NormalizedUsage, type Routing } from './types'

export interface ProbeResult { model: string; at: Date; ok: boolean; detail: string; configError: boolean }

const ZERO: NormalizedUsage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0 }

const hasImages = (request: LlmRequest) => request.messages.some(message =>
  message.content.some(block => (block as { type?: string })?.type === 'image'))

/**
 * Sends protocol-neutral requests to the model the routing picks (roadmap 12.4).
 * Stage 12a: one pick per call, no failover; every HTTP request is booked.
 */
export class LlmClient {
  private readonly logger?: Logger
  private dumpCount = 0
  readonly probes = new Map<string, ProbeResult>()
  readonly lastErrors = new Map<string, { at: Date; message: string }>()

  constructor(
    private ctx: Pick<Runtime, 'http' | 'logger'>,
    readonly routing: Routing,
    private options: { ledger?: UsageLedger; dumpRequestsDir?: string; silentLogs?: boolean } = {},
  ) {
    if (!options.silentLogs) this.logger = ctx.logger('interlude')
  }

  /**
   * env mode keeps the per-task model. llm mode takes the first candidate whose provider may receive this
   * data level (S18) and that has the needed capabilities; `when` candidates wait for the 12b budget.
   */
  select(tag: CallTag, request: LlmRequest): ModelSpec {
    if (this.routing.legacy && tag.task !== 'probe') return this.routing.models[this.routing.legacy[tag.task]]
    const needsTools = !!request.tools?.length, needsImages = hasImages(request)
    for (const candidate of this.routing.routes[tag.category]) {
      const spec = this.routing.models[candidate.model]
      if (candidate.when) continue
      if (dataLevelRank(spec.provider.dataPolicy) < dataLevelRank(tag.dataLevel)) continue
      if (needsTools && !spec.tools || needsImages && !spec.images) continue
      return spec
    }
    throw new LlmError(`没有可用的模型（类别 ${tag.category}，数据级别 ${tag.dataLevel}）。`, 'unsupported')
  }

  send(tag: CallTag, request: LlmRequest) {
    return this.sendTo(this.select(tag, request), tag, request)
  }

  async sendTo(spec: ModelSpec, tag: CallTag, request: LlmRequest): Promise<LlmResponse> {
    // S18 also holds for direct sends such as /route probe.
    if (dataLevelRank(spec.provider.dataPolicy) < dataLevelRank(tag.dataLevel)) throw new LlmError('该模型不能接收这一数据级别的请求。', 'unsupported')
    const body = spec.provider.protocol === 'gemini' ? geminiBody(spec, request) : anthropicBody(spec, request)
    const apiKey = providerKey(spec.provider)
    if (!apiKey) throw new Error(`缺少环境变量 ${spec.provider.keyEnv[0]}。`)
    if (this.options.dumpRequestsDir) {
      // Diagnostic-only copy of the body; headers (and so the key) are never written.
      await mkdir(this.options.dumpRequestsDir, { recursive: true })
      await writeFile(join(this.options.dumpRequestsDir, `${Date.now()}-${++this.dumpCount}.json`), JSON.stringify(body, null, 2))
    }
    const sentAt = new Date()
    let usage = ZERO, result = 'ok'
    try {
      const response = spec.provider.protocol === 'gemini'
        ? await sendGemini(this.ctx, spec, apiKey, body as ReturnType<typeof geminiBody>, request.timeout)
        : await sendAnthropic(this.ctx, spec, apiKey, body as ReturnType<typeof anthropicBody>, request.timeout)
      usage = response.usage
      return response
    } catch (error) {
      result = error instanceof LlmError ? error.kind : 'error'
      usage = (error as { usage?: NormalizedUsage }).usage ?? ZERO
      this.lastErrors.set(spec.id, { at: sentAt, message: error instanceof Error ? error.message : String(error) })
      throw error
    } finally {
      this.logger?.info('模型 token 用量 模型=%s 输入=%d 输出=%d 缓存写入=%d 缓存命中=%d 思考=%d 结果=%s',
        spec.id, usage.input, usage.output, usage.cacheWrite, usage.cacheRead, usage.thinking, result)
      await this.book(spec, tag, sentAt, usage, result)
    }
  }

  private async book(spec: ModelSpec, tag: CallTag, sentAt: Date, usage: NormalizedUsage, result: string) {
    if (!this.options.ledger) return
    const row: UsageRow = {
      requestId: randomUUID(), ...(tag.turnId ? { turnId: tag.turnId } : {}),
      category: tag.category, dataLevel: tag.dataLevel, task: tag.task,
      provider: spec.provider.id, model: spec.id, modelName: spec.model, sentAt: sentAt.toISOString(),
      ...usage, ...requestCost(spec, usage, sentAt), result, durationMs: Date.now() - sentAt.getTime(),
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
        result = { model: spec.id, at: new Date(), ok, detail: ok ? '正常' : 'JSON 内容不对', configError: false }
      } catch (error) {
        const kind = error instanceof LlmError ? error.kind : 'error'
        // Reported only: selection does not read probe results yet (no failover in stage 12a).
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
