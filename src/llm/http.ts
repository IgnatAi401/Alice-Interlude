import type { Runtime } from '../runtime'
import { LlmError, type LlmErrorKind } from './types'

export type HttpContext = Pick<Runtime, 'http'>

const statusKind = (status: number): LlmErrorKind =>
  status === 429 ? 'rate-limit' : status === 401 || status === 403 ? 'auth'
    : status === 400 || status === 404 ? 'bad-request' : status >= 500 ? 'server' : 'http'

/**
 * Reads only structured fields of a 429: the Retry-After header, Gemini's RetryInfo.retryDelay and QuotaFailure ids
 * ("...PerDay...", spend/billing). The message text is consulted for the spending-cap case only, and nothing is kept.
 */
export function rateLimitHint(retryAfter: string | undefined, body: unknown): { retryAfterMs?: number; scope?: 'daily' | 'spend' } {
  let retryAfterMs: number | undefined
  const seconds = Number(retryAfter)
  if (retryAfter && Number.isFinite(seconds) && seconds >= 0) retryAfterMs = seconds * 1000
  const error = (body as { error?: { message?: unknown; details?: unknown } } | undefined)?.error
  const details = Array.isArray(error?.details) ? error.details as Array<Record<string, unknown>> : []
  const ids: string[] = []
  for (const detail of details) {
    const type = String(detail['@type'] ?? '')
    if (type.endsWith('RetryInfo') && typeof detail.retryDelay === 'string') {
      const delay = Number(detail.retryDelay.replace(/s$/, ''))
      if (Number.isFinite(delay) && delay >= 0) retryAfterMs ??= delay * 1000
    }
    if (type.endsWith('QuotaFailure') && Array.isArray(detail.violations)) {
      for (const violation of detail.violations as Array<Record<string, unknown>>) ids.push(String(violation.quotaId ?? ''), String(violation.quotaMetric ?? ''))
    }
  }
  const words = [...ids, typeof error?.message === 'string' ? error.message : ''].join(' ')
  const scope = /spend|billing|budget/i.test(words) ? 'spend' as const : ids.some(id => /PerDay/i.test(id)) ? 'daily' as const : undefined
  return { retryAfterMs, scope }
}

/** POST without following redirects; errors carry only the status (no body, no headers: S19). */
export async function postJson<T>(ctx: HttpContext, url: string, body: unknown, headers: Record<string, string>, timeout: number): Promise<T> {
  try {
    return await ctx.http.post<T>(url, body, { headers, timeout, redirect: 'error' })
  } catch (error) {
    const response = (error as { response?: { status?: number; retryAfter?: string; body?: unknown } })?.response
    const status = response?.status
    if (!status) throw new LlmError('模型接口请求失败（网络或超时）。', 'network')
    const hint = status === 429 ? rateLimitHint(response.retryAfter, response.body) : {}
    throw new LlmError(`模型接口请求失败（HTTP ${status}${hint.scope === 'daily' ? '，每日额度' : hint.scope === 'spend' ? '，消费上限' : ''}）。`,
      statusKind(status), status, hint.retryAfterMs, hint.scope)
  }
}
