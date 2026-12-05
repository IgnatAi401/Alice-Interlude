import { createHash } from 'node:crypto'

/** One topic visitors asked about that the knowledge base could not answer (roadmap 4.10.6). */
export interface KnowledgeGap {
  topic: string
  /** Distinct visitors, not messages: one visitor repeating a question counts once. */
  count: number
  firstAt: string
  lastAt: string
  /** Short hashes of participant keys; a guest code is a whole credential and is never stored. */
  visitors: string[]
}

const KEY = 'kb.gaps'
const MAX_TOPIC_CHARS = 60
const MAX_GAPS = 50
const MAX_VISITORS = 30

/** Same topic regardless of case, spacing and punctuation. */
export const gapKey = (topic: string) => topic.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')

export function normalizeGapTopic(value: unknown) {
  if (typeof value !== 'string') return ''
  const topic = value.replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim()
  return topic.length > MAX_TOPIC_CHARS ? topic.slice(0, MAX_TOPIC_CHARS) : topic
}

/**
 * Counted in runtime_meta. Each call is one synchronous read-modify-write on the DatabaseSync handle,
 * so parallel visitor turns cannot lose an update.
 */
export class GapStore {
  constructor(private meta: { getMeta(key: string): string | undefined; setMeta(key: string, value: string): void }) {}

  list(): KnowledgeGap[] {
    try {
      const value = JSON.parse(this.meta.getMeta(KEY) ?? '[]') as unknown
      return Array.isArray(value) ? value.filter((gap): gap is KnowledgeGap => !!gap && typeof gap.topic === 'string') : []
    } catch { return [] }
  }

  record(rawTopic: unknown, participantKey: string, now: Date) {
    const topic = normalizeGapTopic(rawTopic), key = gapKey(topic)
    if (!key) return
    const visitor = createHash('sha256').update(participantKey).digest('hex').slice(0, 12)
    const gaps = this.list()
    const existing = gaps.find(gap => gapKey(gap.topic) === key)
    if (existing) {
      existing.lastAt = now.toISOString()
      if (!existing.visitors.includes(visitor)) {
        existing.count++
        existing.visitors = [...existing.visitors, visitor].slice(-MAX_VISITORS)
      }
    } else {
      if (gaps.length >= MAX_GAPS) gaps.splice(gaps.indexOf(gaps.reduce((oldest, gap) => gap.lastAt < oldest.lastAt ? gap : oldest)), 1)
      gaps.push({ topic, count: 1, firstAt: now.toISOString(), lastAt: now.toISOString(), visitors: [visitor] })
    }
    this.meta.setMeta(KEY, JSON.stringify(gaps))
  }

  /** Most-asked first, then most recent; only topics seen within the last `days`. */
  top(limit: number, now: Date, days = 14) {
    const since = new Date(now.getTime() - days * 86_400_000).toISOString()
    return this.list().filter(gap => gap.lastAt >= since)
      .sort((left, right) => right.count - left.count || right.lastAt.localeCompare(left.lastAt))
      .slice(0, limit)
  }

  /** An interview question was asked about it. */
  remove(topic: string) {
    const key = gapKey(topic)
    this.meta.setMeta(KEY, JSON.stringify(this.list().filter(gap => gapKey(gap.topic) !== key)))
  }

  clear() { this.meta.setMeta(KEY, '[]') }
}
