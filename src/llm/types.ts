import type { LoopMessage, LoopResponse, ToolChoice } from '../capabilities/loop'
import type { ToolDefinition } from '../capabilities/registry'

/** Task category (roadmap 12.3): picks the candidate chain. */
export type CallCategory = 'owner-chat' | 'visitor-chat' | 'background' | 'memory' | 'public-aux'
export const CALL_CATEGORIES: CallCategory[] = ['owner-chat', 'visitor-chat', 'background', 'memory', 'public-aux']

/** Outbound data level: the most sensitive data the request body may carry. Ordered public < session < private. */
export type DataLevel = 'public' | 'session' | 'private'
export const DATA_LEVELS: DataLevel[] = ['public', 'session', 'private']
export const dataLevelRank = (level: DataLevel) => DATA_LEVELS.indexOf(level)

/** Legacy per-task model choice (LLM_MODEL / LLM_COMPACTION_MODEL / LLM_ALTER_MODEL). */
export type CallTask = 'narrative' | 'compaction' | 'alter' | 'name' | 'probe'

/** Fixed by the host at the call site, never derived from content or model output (S18). */
export interface CallTag {
  category: CallCategory
  dataLevel: DataLevel
  task: CallTask
  /** One execution budget per turn id (roadmap 12.5): deadline, request count, one output retry. */
  turnId?: string
  /** The turn was superseded or invalidated: no further request is sent. */
  cancelled?: () => boolean
}

export interface CacheControl { type: 'ephemeral'; ttl: '1h' | '5m' }
export interface TextBlock { type: 'text'; text: string; cache_control?: CacheControl }
export interface ImageBlock {
  type: 'image'
  source: { type: 'base64'; media_type: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'; data: string }
}

/** Protocol-neutral request; blocks use the Anthropic shape, which the Gemini adapter converts. */
export interface LlmRequest {
  system: TextBlock[]
  messages: LoopMessage[]
  tools?: ToolDefinition[]
  toolChoice?: ToolChoice
  temperature: number
  maxTokens: number
  timeout: number
}

/** Per HTTP request; each adapter maps its protocol's fields here (roadmap 12.4). */
export interface NormalizedUsage {
  /** Billed at the input price: never includes cache hits. */
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  thinking: number
}

export interface LlmResponse extends LoopResponse {
  usage: NormalizedUsage
}

export type Protocol = 'anthropic' | 'gemini'

export interface PriceEntry {
  /** YYYY-MM-DD; the newest entry not after the request date applies. */
  from: string
  /** USD per million tokens. */
  input: number
  cached: number
  output: number
}

export interface ProviderSpec {
  id: string
  protocol: Protocol
  baseUrl: string
  /** Environment variable names; the first set one wins. */
  keyEnv: string[]
  dataPolicy: DataLevel
  /** Day boundary for free quotas and the /route daily counts. */
  quotaTimezone: string
  budget?: BudgetSpec
}

/** Read and validated now; enforced from stage 12b. */
export interface BudgetSpec {
  monthlyUsd: number
  dailyUsd?: number
  reserveUsd: number
  ampleMarginUsd: number
  pace: boolean
  timezone: string
}

export interface ModelSpec {
  id: string
  provider: ProviderSpec
  model: string
  /** 'off', a level name such as 'low', or 'default' (send nothing). */
  thinking: string
  /** Extra output tokens kept for thinking when thinking is not off (Gemini counts it against maxOutputTokens). */
  thinkingTokens: number
  tools: boolean
  images: boolean
  dailyRequests?: number
  prices: PriceEntry[]
}

export interface Candidate { model: string; when?: 'ample' | 'surplus' }

export interface Routing {
  /** 'env' = no llm section: one model per task from LLM_*, exactly as before stage 12. */
  source: 'llm' | 'env'
  models: Record<string, ModelSpec>
  routes: Record<CallCategory, Candidate[]>
  /** env mode only. */
  legacy?: Record<Exclude<CallTask, 'probe'>, string>
  /** Whether Telegram downloads images for the narrator. */
  vision: boolean
  /** attemptSeconds caps one request while another candidate is still left to try. */
  turn?: { deadlineSeconds: Partial<Record<CallCategory, number>>; maxRequests: number; attemptSeconds: number }
}

/** A failed model HTTP request; message never includes the response body or headers (S19). */
export class LlmError extends Error {
  constructor(message: string, readonly kind: LlmErrorKind, readonly status?: number,
    /** From Retry-After or Gemini RetryInfo, when the answer gave one. */
    readonly retryAfterMs?: number,
    /** What a 429 ran into, read from structured error details: a daily quota, a spending cap, or unknown (per-minute). */
    readonly limitScope?: 'daily' | 'spend',
    /** For 'unavailable': the earliest time some candidate frees up. */
    readonly retryAt?: number) { super(message) }
}
export type LlmErrorKind = 'network' | 'rate-limit' | 'auth' | 'bad-request' | 'server' | 'http' | 'truncated' | 'refusal' | 'unsupported'
  /** The answer was not usable JSON or failed the task check (roadmap 12.5, second layer). */
  | 'invalid-output'
  /** No candidate may take the request now (cooldown, quota, budget, S18). */
  | 'unavailable'
  /** The turn ran out of time or requests, or was invalidated. */
  | 'turn-budget'
