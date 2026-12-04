import type { Storage } from '../database'
import type { CallTag, ModelSpec, NormalizedUsage } from './types'

export const USAGE_TABLE = 'interlude_model_usage'
const RETENTION_DAYS = 90

/** One row per physical HTTP request (roadmap 12.7). Holds no content and no key. */
export interface UsageRow {
  requestId: string
  turnId?: string
  category: CallTag['category']
  dataLevel: CallTag['dataLevel']
  task: CallTag['task']
  provider: string
  model: string
  modelName: string
  sentAt: string
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  thinking: number
  /** The price entry's from date; absent when the model has no price table. */
  priceVersion?: string
  costUsd: number
  /** 'ok' or an LlmErrorKind. */
  result: string
  durationMs: number
}

/** USD for one request at the price in force on the request date (UTC); thinking is billed as output. */
export function requestCost(spec: ModelSpec, usage: NormalizedUsage, sentAt: Date) {
  const day = sentAt.toISOString().slice(0, 10)
  const price = [...spec.prices].reverse().find(entry => entry.from <= day)
  if (!price) return { costUsd: 0 }
  // A cache write is billed like ordinary input; only Anthropic reports it.
  const cost = ((usage.input + usage.cacheWrite) * price.input + usage.cacheRead * price.cached
    + (usage.output + usage.thinking) * price.output) / 1_000_000
  return { costUsd: Math.round(cost * 1e8) / 1e8, priceVersion: price.from }
}

export function localDate(date: Date, timeZone: string) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
}

export class UsageLedger {
  private prunedAt = 0
  constructor(private storage: Pick<Storage, 'create' | 'get' | 'remove'>) {}

  async record(row: UsageRow) {
    await this.storage.create(USAGE_TABLE, row)
    if (Date.now() - this.prunedAt > 60 * 60 * 1000) {
      this.prunedAt = Date.now()
      await this.storage.remove(USAGE_TABLE, { sentAt: { $lte: new Date(Date.now() - RETENTION_DAYS * 86_400_000).toISOString() } })
    }
  }

  async since(date: Date) {
    return await this.storage.get(USAGE_TABLE, { sentAt: { $gte: date.toISOString() } }, { sort: { sentAt: 'asc' } }) as UsageRow[]
  }
}
