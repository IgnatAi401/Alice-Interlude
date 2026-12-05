import { postJson, type HttpContext } from './http'
import { LlmError, type LlmRequest, type LlmResponse, type ModelSpec, type NormalizedUsage } from './types'

export const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com'

interface GeminiPart { text?: string; thought?: boolean; inlineData?: { mimeType: string; data: string } }
interface GeminiResponse {
  candidates?: Array<{ content?: { parts?: GeminiPart[] }; finishReason?: string }>
  promptFeedback?: { blockReason?: string }
  usageMetadata?: { promptTokenCount?: number; cachedContentTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number }
}

/** Gemini has no explicit cache breakpoints; a stable prefix gets implicit caching, so cache_control is dropped. */
function parts(content: unknown[]): GeminiPart[] {
  return content.map(block => {
    const item = block as { type?: string; text?: unknown; source?: { media_type?: string; data?: string } }
    if (item.type === 'text') return { text: String(item.text ?? '') }
    if (item.type === 'image' && item.source?.media_type && item.source.data) return { inlineData: { mimeType: item.source.media_type, data: item.source.data } }
    // Tool blocks never get here: tool turns only pick models with tools: true, which config limits to the anthropic protocol.
    throw new LlmError('Gemini 适配层不支持此内容块。', 'unsupported')
  })
}

/**
 * Gemini 2.x takes thinkingBudget (and rejects thinkingLevel); Gemini 3 and later take thinkingLevel and cannot
 * switch thinking off, so off there means minimal. Some 3.x models reject minimal too (gemini-3.8-flash answers
 * 400): /route probe shows it, and such a model needs thinking: low. 2.5 Pro cannot go to budget 0 either.
 */
export function geminiThinking(model: string, thinking: string, tokens: number) {
  if (thinking === 'default') return { config: undefined, thinks: true }
  if (/^gemini-2\./.test(model)) {
    return thinking === 'off' ? { config: { thinkingBudget: 0 }, thinks: false } : { config: { thinkingBudget: tokens }, thinks: true }
  }
  return { config: { thinkingLevel: thinking === 'off' ? 'minimal' : thinking }, thinks: true }
}

/** Config-time check for combinations the API would only reject on a real request. */
export function geminiThinkingError(model: string, thinking: string) {
  if (thinking === 'off' && /^gemini-2\.5-pro/.test(model)) return 'gemini-2.5-pro 不能关闭思考，请改用 minimal/low/medium/high 或 default。'
  return undefined
}

export function geminiBody(spec: ModelSpec, request: LlmRequest) {
  if (request.tools?.length) throw new LlmError('Gemini 适配层暂不支持工具。', 'unsupported')
  const { config: thinkingConfig, thinks } = geminiThinking(spec.model, spec.thinking, spec.thinkingTokens)
  return {
    systemInstruction: { parts: request.system.map(block => ({ text: block.text })) },
    contents: request.messages.map(message => ({ role: message.role === 'assistant' ? 'model' : 'user', parts: parts(message.content) })),
    generationConfig: {
      temperature: request.temperature,
      // Thinking tokens count against maxOutputTokens, so they get their own allowance.
      maxOutputTokens: request.maxTokens + (thinks ? spec.thinkingTokens : 0),
      responseMimeType: 'application/json',
      ...(thinkingConfig ? { thinkingConfig } : {}),
    },
  }
}

const REFUSED = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY'])

/** Native generateContent. The key goes in a header, never in the URL (S19). */
export async function sendGemini(ctx: HttpContext, spec: ModelSpec, apiKey: string, body: ReturnType<typeof geminiBody>, timeout: number): Promise<LlmResponse> {
  const endpoint = `${spec.provider.baseUrl.replace(/\/+$/, '')}/v1beta/models/${encodeURIComponent(spec.model)}:generateContent`
  const response = await postJson<GeminiResponse>(ctx, endpoint, body,
    { 'content-type': 'application/json', 'x-goog-api-key': apiKey }, timeout)
  const meta = response.usageMetadata ?? {}
  const cached = meta.cachedContentTokenCount ?? 0
  // promptTokenCount includes cached tokens; thoughts are billed as output but reported apart.
  const usage: NormalizedUsage = {
    input: Math.max(0, (meta.promptTokenCount ?? 0) - cached), cacheRead: cached, cacheWrite: 0,
    output: meta.candidatesTokenCount ?? 0, thinking: meta.thoughtsTokenCount ?? 0,
  }
  const fail = (message: string, kind: 'truncated' | 'refusal') => Object.assign(new LlmError(message, kind), { usage })
  if (response.promptFeedback?.blockReason) throw fail('模型拒绝了本轮请求。', 'refusal')
  const candidate = response.candidates?.[0]
  if (candidate?.finishReason === 'MAX_TOKENS') throw fail('模型输出达到 maxTokens，未提交截断结果；请提高输出上限。', 'truncated')
  if (candidate?.finishReason && REFUSED.has(candidate.finishReason)) throw fail('模型拒绝了本轮请求。', 'refusal')
  const text = (candidate?.content?.parts ?? []).filter(part => !part.thought && typeof part.text === 'string').map(part => part.text).join('')
  return { content: text ? [{ type: 'text', text }] : [], stop_reason: 'end_turn', usage }
}
