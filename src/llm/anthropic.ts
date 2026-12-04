import type { LoopResponse } from '../capabilities/loop'
import { postJson, type HttpContext } from './http'
import { LlmError, type LlmRequest, type LlmResponse, type ModelSpec } from './types'

export const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com'
// Model codes go into the request body only; this just rejects whitespace and control characters.
export const MODEL_NAME_PATTERN = /^[a-z0-9][a-z0-9._:/-]*$/i

interface MessagesResponse extends LoopResponse {
  usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number }
}

/** Field order is kept from the pre-adapter narrator so request bodies (and cache prefixes) stay identical. */
export function anthropicBody(spec: ModelSpec, request: LlmRequest) {
  if (!MODEL_NAME_PATTERN.test(spec.model)) throw new Error('模型名格式无效。')
  if (!Number.isInteger(request.maxTokens) || request.maxTokens < 1) throw new Error('maxTokens 必须大于 0。')
  return {
    model: spec.model,
    max_tokens: request.maxTokens,
    temperature: request.temperature,
    thinking: { type: 'disabled' },
    ...(request.tools ? { tools: request.tools, tool_choice: request.toolChoice ?? { type: 'auto' } } : {}),
    system: request.system,
    messages: request.messages,
  }
}

/** Anthropic Messages (Anthropic itself, DeepSeek's /anthropic). */
export async function sendAnthropic(ctx: HttpContext, spec: ModelSpec, apiKey: string, body: ReturnType<typeof anthropicBody>, timeout: number): Promise<LlmResponse> {
  const endpoint = `${spec.provider.baseUrl.replace(/\/+$/, '')}/v1/messages`
  const response = await postJson<MessagesResponse>(ctx, endpoint, body,
    { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }, timeout)
  // DeepSeek and Anthropic both report input_tokens without cache hits.
  const usage = {
    input: response.usage?.input_tokens ?? 0,
    cacheRead: response.usage?.cache_read_input_tokens ?? 0,
    cacheWrite: response.usage?.cache_creation_input_tokens ?? 0,
    output: response.usage?.output_tokens ?? 0,
    thinking: 0,
  }
  if (response.stop_reason === 'max_tokens') throw Object.assign(new LlmError('模型输出达到 maxTokens，未提交截断结果；请提高输出上限。', 'truncated'), { usage })
  if (response.stop_reason === 'refusal') throw Object.assign(new LlmError('模型拒绝了本轮请求。', 'refusal'), { usage })
  return { content: response.content, stop_reason: response.stop_reason, usage }
}
