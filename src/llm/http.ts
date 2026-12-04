import type { Runtime } from '../runtime'
import { LlmError, type LlmErrorKind } from './types'

export type HttpContext = Pick<Runtime, 'http'>

const statusKind = (status: number): LlmErrorKind =>
  status === 429 ? 'rate-limit' : status === 401 || status === 403 ? 'auth'
    : status === 400 || status === 404 ? 'bad-request' : status >= 500 ? 'server' : 'http'

/** POST without following redirects; errors carry only the status (no body, no headers: S19). */
export async function postJson<T>(ctx: HttpContext, url: string, body: unknown, headers: Record<string, string>, timeout: number): Promise<T> {
  try {
    return await ctx.http.post<T>(url, body, { headers, timeout, redirect: 'error' })
  } catch (error) {
    const status = (error as { response?: { status?: number } })?.response?.status
    throw status
      ? new LlmError(`模型接口请求失败（HTTP ${status}）。`, statusKind(status), status)
      : new LlmError('模型接口请求失败（网络或超时）。', 'network')
  }
}
