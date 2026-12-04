/**
 * Generated text can contain fences or explanations. Try a few safe views of
 * the response before treating the request itself as failed: raw text, code
 * fence bodies (including unclosed fences), and balanced JSON values embedded
 * in explanatory prose.  The scanner deliberately respects quoted braces.
 */
export function parseJsonResponse<T>(text: string, source: string): T {
  const normalized = String(text ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/[\u200B-\u200D\u2060]/g, '')
    .trim()
  for (const candidate of jsonCandidates(normalized)) {
    try {
      const value = JSON.parse(candidate)
      if (value && typeof value === 'object' && !Array.isArray(value)) return value as T
    } catch { /* Try the next bounded JSON candidate. */ }
  }
  throw new Error(`${source} returned invalid JSON.`)
}

function jsonCandidates(text: string) {
  if (!text) return []
  const candidates = new Set<string>()
  const add = (value: string) => {
    const trimmed = value.replace(/^\uFEFF/, '').trim()
    if (trimmed) candidates.add(trimmed)
  }

  add(text)
  const fence = /```(?:json|javascript|js|jsonc)?\s*/ig
  for (let match = fence.exec(text); match; match = fence.exec(text)) {
    const bodyStart = match.index + match[0].length
    const closingFence = text.indexOf('```', bodyStart)
    add(closingFence < 0 ? text.slice(bodyStart) : text.slice(bodyStart, closingFence))
  }
  for (const candidate of [...candidates]) {
    for (const value of balancedJsonValues(candidate)) add(value)
  }
  return [...candidates]
}

function balancedJsonValues(text: string) {
  const values: string[] = []
  for (let start = 0; start < text.length; start++) {
    const opening = text[start]
    if (opening !== '{' && opening !== '[') continue
    const stack = [opening === '{' ? '}' : ']']
    let inString = false
    let escaped = false
    for (let index = start + 1; index < text.length; index++) {
      const char = text[index]
      if (inString) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') inString = false
        continue
      }
      if (char === '"') {
        inString = true
        continue
      }
      if (char === '{') stack.push('}')
      else if (char === '[') stack.push(']')
      else if (char === '}' || char === ']') {
        if (stack.at(-1) !== char) break
        stack.pop()
        if (!stack.length) {
          values.push(text.slice(start, index + 1))
          break
        }
      }
    }
  }
  return values
}
