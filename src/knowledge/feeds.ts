import { createPublicHostCheck, isPrivateHost } from '../web-policy'
import { lstat, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expandHome } from '../capabilities/skills'
import { calendarDayKey } from '../time'

/**
 * Automatic import of public sources into feeds/<source>.md (roadmap 4.10.5, S15). The owner writing an
 * account into config.yaml is the authorization; addresses are fixed here, never chosen by a model.
 */
export interface FeedsConfig {
  github: { enabled: boolean; user: string }
  rss: { enabled: boolean; url: string; title: string }
  bangumi: { enabled: boolean; user: string }
  /** The key stays in the environment and only ever travels in the request (never in files or logs). */
  steam: { enabled: boolean; steamId: string; keyEnv: string }
}

export const DEFAULT_FEEDS_CONFIG: FeedsConfig = {
  github: { enabled: false, user: '' },
  rss: { enabled: false, url: '', title: '' },
  bangumi: { enabled: false, user: '' },
  steam: { enabled: false, steamId: '', keyEnv: 'STEAM_API_KEY' },
}

export const FEED_SOURCES = ['github', 'rss', 'bangumi', 'steam'] as const
export type FeedSource = typeof FEED_SOURCES[number]

const MAX_BODY_BYTES = 1024 * 1024
const TIMEOUT_MS = 15_000
const MAX_REDIRECTS = 3
const KEEP_DAYS = 30
const MAX_FILE_CHARS = 2_000
/** After a failure, try again a few hours later rather than waiting a whole day. */
const RETRY_AFTER_MS = 3 * 3_600_000
const USER_AGENT = 'Alice-Interlude-feeds/1.0'

/** Messages carry no URL, query string or response body: the Steam key is in the query (S19). */
export class FeedError extends Error {}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>

/**
 * GET over HTTPS with no credentials: redirects only to the same host, at most 1 MB, 15 seconds in all
 * (body included). Anything else throws FeedError and the caller keeps the previous file.
 */
export async function fetchPublic(url: string, headers: Record<string, string> = {}, fetchImpl: FetchLike = fetch,
  isPublic: (url: string) => Promise<boolean> = createPublicHostCheck()) {
  const signal = AbortSignal.timeout(TIMEOUT_MS)
  let current = new URL(url)
  if (current.protocol !== 'https:') throw new FeedError('只接受 HTTPS 地址')
  if (current.username || current.password) throw new FeedError('地址里不能带账号密码')
  const host = current.host
  for (let hop = 0; ; hop++) {
    // Every hop: a configured RSS address (or a name that later resolves inward) must not read the LAN into
    // the knowledge base, which visitors see. fetch resolves the name again, so this narrows DNS rebinding
    // rather than closing it; the same trade-off as the browser observer.
    const hostname = current.hostname.toLowerCase().replace(/\.$/, '')
    if (isPrivateHost(hostname) || !await isPublic(current.toString())) throw new FeedError('目标是本机或内网地址')
    let response: Response
    try {
      response = await fetchImpl(current.toString(), {
        method: 'GET', redirect: 'manual', credentials: 'omit', signal,
        headers: { 'user-agent': USER_AGENT, ...headers },
      })
    } catch {
      throw new FeedError(signal.aborted ? '超时' : '连接失败')
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined)
      const location = response.headers.get('location')
      if (!location || hop >= MAX_REDIRECTS) throw new FeedError('跳转过多或缺少目标')
      const next = new URL(location, current)
      if (next.protocol !== 'https:' || next.host !== host) throw new FeedError('跳转到了其他主机')
      current = next
      continue
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new FeedError(`HTTP ${response.status}`)
    }
    const declared = Number(response.headers.get('content-length') ?? 0)
    if (declared > MAX_BODY_BYTES) {
      await response.body?.cancel().catch(() => undefined)
      throw new FeedError('响应超过 1 MB')
    }
    return readLimited(response, signal)
  }
}

async function readLimited(response: Response, signal: AbortSignal) {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_BODY_BYTES) throw new FeedError('响应超过 1 MB')
      chunks.push(value)
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    if (error instanceof FeedError) throw error
    throw new FeedError(signal.aborted ? '超时' : '读取失败')
  }
  return Buffer.concat(chunks).toString('utf8')
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

/** One line of plain text: CDATA unwrapped, tags dropped, entities decoded, control characters removed. */
export function plainText(value: unknown, max = 200) {
  if (typeof value !== 'string') return ''
  const text = value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
      if (code[0] === '#') {
        const point = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : Number(code.slice(1))
        return Number.isInteger(point) && point > 31 && point < 0x110000 ? String.fromCodePoint(point) : ' '
      }
      return ENTITIES[code.toLowerCase()] ?? match
    })
    // Second pass: feeds often escape their HTML once (&lt;p&gt;).
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    // A leading # or --- would become a heading or frontmatter in the generated file.
    .replace(/^[#>\-\s]+/, '')
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

export interface FeedSection { heading: string; lines: string[] }

/** Newest first; sections are dropped whole once the file would pass 2 000 characters. */
export function renderFeed(title: string, sections: FeedSection[], now: Date, timezone: string) {
  const head = `---\ntitle: ${plainText(title, 60) || '动态'}\nupdated: ${calendarDayKey(now, timezone)}\n---\n`
  let body = ''
  for (const section of sections) {
    const lines = section.lines.filter(Boolean)
    if (!lines.length) continue
    const block = `\n## ${plainText(section.heading, 80) || '动态'}\n\n${lines.join('\n')}\n`
    if (head.length + body.length + block.length > MAX_FILE_CHARS) break
    body += block
  }
  return body ? head + body : undefined
}

const within = (value: unknown, now: Date) => {
  const time = typeof value === 'string' || typeof value === 'number' ? new Date(value).getTime() : NaN
  return Number.isFinite(time) && time <= now.getTime() + 86_400_000 && now.getTime() - time <= KEEP_DAYS * 86_400_000 ? time : undefined
}

/** Groups dated lines by story-local day, newest day first; a line repeated that day gets a count. */
function byDay(items: Array<{ time: number; line: string }>, timezone: string) {
  const days = new Map<string, Map<string, number>>()
  for (const item of items.sort((left, right) => right.time - left.time)) {
    const day = calendarDayKey(new Date(item.time), timezone)
    const lines = days.get(day) ?? new Map<string, number>()
    lines.set(item.line, (lines.get(item.line) ?? 0) + 1)
    days.set(day, lines)
  }
  return [...days].map(([heading, lines]) => ({
    heading, lines: [...lines].slice(0, 8).map(([line, count]) => count > 1 ? `${line}（${count} 次）` : line),
  }))
}

const parseJson = (text: string) => {
  try { return JSON.parse(text) as unknown } catch { throw new FeedError('返回的不是 JSON') }
}
const record = (value: unknown): Record<string, any> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {}
const account = (value: string) => {
  const trimmed = value.trim()
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(trimmed)) throw new FeedError('账号为空或格式不对')
  return trimmed
}

export async function githubFeed(config: FeedsConfig['github'], now: Date, timezone: string, fetchImpl?: FetchLike) {
  const user = account(config.user)
  const data = parseJson(await fetchPublic(`https://api.github.com/users/${encodeURIComponent(user)}/events/public?per_page=100`,
    { accept: 'application/vnd.github+json' }, fetchImpl))
  if (!Array.isArray(data)) throw new FeedError('返回格式不对')
  const items: Array<{ time: number; line: string }> = []
  for (const raw of data.slice(0, 100)) {
    const event = record(raw), payload = record(event.payload)
    const time = within(event.created_at, now)
    const repo = plainText(record(event.repo).name, 80)
    if (time === undefined || !repo) continue
    const firstLine = (value: unknown) => plainText(typeof value === 'string' ? value.split('\n')[0] : '', 80)
    let line = ''
    switch (event.type) {
      case 'PushEvent': {
        const message = Array.isArray(payload.commits) ? firstLine(record(payload.commits.at(-1)).message) : ''
        line = `- 提交到 ${repo}${message ? `：${message}` : ''}`
        break
      }
      case 'CreateEvent':
        if (payload.ref_type === 'repository') line = `- 新建仓库 ${repo}`
        else if (payload.ref_type === 'tag') line = `- ${repo} 打了标签 ${plainText(payload.ref, 40)}`
        break
      case 'ReleaseEvent': line = `- ${repo} 发布了 ${plainText(record(payload.release).name || record(payload.release).tag_name, 60)}`; break
      case 'PublicEvent': line = `- 公开了仓库 ${repo}`; break
      case 'WatchEvent': line = `- 收藏了 ${repo}`; break
      case 'ForkEvent': line = `- fork 了 ${repo}`; break
      case 'PullRequestEvent':
        if (payload.action === 'opened') line = `- 在 ${repo} 提交 PR：${plainText(record(payload.pull_request).title, 80)}`
        break
      case 'IssuesEvent':
        if (payload.action === 'opened') line = `- 在 ${repo} 开了 issue：${plainText(record(payload.issue).title, 80)}`
        break
    }
    if (line) items.push({ time, line })
  }
  return renderFeed(`GitHub 动态（${user}）`, byDay(items, timezone), now, timezone)
}

export async function rssFeed(config: FeedsConfig['rss'], now: Date, timezone: string, fetchImpl?: FetchLike) {
  if (!config.url.trim()) throw new FeedError('没有填写地址')
  const xml = await fetchPublic(config.url.trim(), { accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' }, fetchImpl)
  const blocks = xml.match(/<item\b[\s\S]*?<\/item>|<entry\b[\s\S]*?<\/entry>/gi) ?? []
  if (!blocks.length && !/<(rss|feed|rdf:RDF)\b/i.test(xml)) throw new FeedError('不是 RSS 或 Atom')
  const tag = (block: string, names: string[]) => {
    for (const name of names) {
      const match = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, 'i').exec(block)
      if (match) return match[1]
    }
    return ''
  }
  const sections: Array<FeedSection & { time: number }> = []
  for (const block of blocks.slice(0, 50)) {
    const title = plainText(tag(block, ['title']), 80)
    if (!title) continue
    const dateText = plainText(tag(block, ['pubDate', 'published', 'updated', 'dc:date']), 60)
    const time = within(dateText, now)
    if (time === undefined) continue
    const link = plainText(tag(block, ['link']) || /<link\b[^>]*href="([^"]+)"/i.exec(block)?.[1], 200)
    const summary = plainText(tag(block, ['description', 'summary', 'content:encoded', 'content']), 160)
    sections.push({ time, heading: title, lines: [
      `日期：${calendarDayKey(new Date(time), timezone)}`,
      ...(/^https:\/\//.test(link) ? [`链接：${link}`] : []),
      ...(summary ? [summary] : []),
    ] })
  }
  sections.sort((left, right) => right.time - left.time)
  return renderFeed(config.title.trim() || '博客文章', sections.slice(0, 10), now, timezone)
}

const BANGUMI_VERBS: Record<number, string> = { 1: '读', 2: '看', 3: '听', 4: '玩', 6: '看' }

export async function bangumiFeed(config: FeedsConfig['bangumi'], now: Date, timezone: string, fetchImpl?: FetchLike) {
  const user = account(config.user)
  const data = record(parseJson(await fetchPublic(`https://api.bgm.tv/v0/users/${encodeURIComponent(user)}/collections?limit=30`,
    { accept: 'application/json' }, fetchImpl)))
  if (!Array.isArray(data.data)) throw new FeedError('返回格式不对')
  const items: Array<{ time: number; line: string }> = []
  for (const raw of data.data) {
    const item = record(raw), subject = record(item.subject)
    const time = within(item.updated_at, now)
    const name = plainText(subject.name_cn || subject.name, 60)
    if (time === undefined || !name) continue
    const verb = BANGUMI_VERBS[Number(item.subject_type)] ?? '看'
    const status = ({ 1: `想${verb}`, 2: `${verb}过`, 3: `在${verb}`, 4: '搁置了', 5: '抛弃了' } as Record<number, string>)[Number(item.type)]
    if (!status) continue
    const rate = Number(item.rate) > 0 ? `，评分 ${Number(item.rate)}` : ''
    const comment = plainText(item.comment, 60)
    items.push({ time, line: `- ${status}《${name}》${rate}${comment ? `：${comment}` : ''}` })
  }
  return renderFeed(`Bangumi 收藏（${user}）`, byDay(items, timezone), now, timezone)
}

export async function steamFeed(config: FeedsConfig['steam'], env: NodeJS.ProcessEnv, now: Date, timezone: string, fetchImpl?: FetchLike) {
  const steamId = config.steamId.trim()
  if (!/^\d{17}$/.test(steamId)) throw new FeedError('steamId 应为 17 位数字')
  const key = env[config.keyEnv.trim()]?.trim()
  if (!key) throw new FeedError(`没有设置 ${config.keyEnv}`)
  const query = new URLSearchParams({ key, steamid: steamId, format: 'json' })
  const data = record(record(parseJson(await fetchPublic(`https://api.steampowered.com/IPlayerService/GetRecentlyPlayedGames/v1/?${query}`,
    { accept: 'application/json' }, fetchImpl))).response)
  const games = Array.isArray(data.games) ? data.games.map(record) : []
  const lines = games
    .filter(game => Number(game.playtime_2weeks) > 0 && plainText(game.name, 60))
    .sort((left, right) => Number(right.playtime_2weeks) - Number(left.playtime_2weeks))
    .slice(0, 10)
    .map(game => `- ${plainText(game.name, 60)}：约 ${Math.max(0.1, Number(game.playtime_2weeks) / 60).toFixed(1)} 小时`)
  return renderFeed('Steam 最近在玩', [{ heading: `最近两周（截至 ${calendarDayKey(now, timezone)}）`, lines }], now, timezone)
}

/**
 * feeds/<source>.md, written to a hidden temporary file and renamed over the old one. The knowledge
 * directory must already exist; feeds/ is created inside it and must be a real directory, not a link.
 */
export async function writeFeedFile(dir: string, source: FeedSource, text: string) {
  let root: string
  try { root = await realpath(expandHome(dir)) } catch { throw new FeedError('知识库目录不存在') }
  const feeds = join(root, 'feeds')
  const info = await lstat(feeds).catch(() => undefined)
  if (info && !info.isDirectory()) throw new FeedError('feeds 不是普通目录')
  if (!info) await mkdir(feeds)
  const target = join(feeds, `${source}.md`)
  const temp = join(feeds, `.${source}.md.${process.pid}.tmp`)
  try {
    await writeFile(temp, text, { encoding: 'utf8', flag: 'w' })
    await rename(temp, target)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

export interface FeedStatus { day: string; ok: boolean; at: string; error?: string; empty?: boolean }

export interface FeedRunnerDeps {
  config: () => FeedsConfig
  dir: () => string
  timezone: () => string
  env: NodeJS.ProcessEnv
  getMeta: (key: string) => string | undefined
  setMeta: (key: string, value: string) => void
  log: (level: 'info' | 'warn', message: string) => void
  fetchImpl?: FetchLike
}

/** Each enabled source once per story-local day; a failure keeps the old file and retries a few hours later. */
export class FeedRunner {
  private running: Promise<void> | undefined

  constructor(private deps: FeedRunnerDeps) {}

  enabled() { return FEED_SOURCES.filter(source => this.deps.config()[source].enabled) }

  status(source: FeedSource): FeedStatus | undefined {
    try { return JSON.parse(this.deps.getMeta(`kb.feed:${source}`) ?? '') as FeedStatus } catch { return undefined }
  }

  /** Serialized: the hourly timer and /kb_feeds never fetch the same source twice at once. */
  run(now = new Date(), force = false) {
    this.running ??= this.runAll(now, force).finally(() => { this.running = undefined })
    return this.running
  }

  private async runAll(now: Date, force: boolean) {
    const timezone = this.deps.timezone(), today = calendarDayKey(now, timezone)
    for (const source of this.enabled()) {
      const last = this.status(source)
      if (!force && last?.day === today && (last.ok || now.getTime() - new Date(last.at).getTime() < RETRY_AFTER_MS)) continue
      const status: FeedStatus = { day: today, ok: false, at: now.toISOString() }
      try {
        const text = await this.fetchSource(source, now, timezone)
        if (text) await writeFeedFile(this.deps.dir(), source, text)
        // Nothing in the last 30 days: the old file stays, it simply ages.
        else status.empty = true
        status.ok = true
        this.deps.log('info', `知识库导入完成：${source}${text ? '' : '（近 30 天没有内容，保留旧文件）'}`)
      } catch (error) {
        status.error = error instanceof FeedError ? error.message : '写入失败'
        this.deps.log('warn', `知识库导入失败，保留旧文件：${source}：${status.error}`)
      }
      this.deps.setMeta(`kb.feed:${source}`, JSON.stringify(status))
    }
  }

  private fetchSource(source: FeedSource, now: Date, timezone: string) {
    const config = this.deps.config(), fetchImpl = this.deps.fetchImpl
    switch (source) {
      case 'github': return githubFeed(config.github, now, timezone, fetchImpl)
      case 'rss': return rssFeed(config.rss, now, timezone, fetchImpl)
      case 'bangumi': return bangumiFeed(config.bangumi, now, timezone, fetchImpl)
      case 'steam': return steamFeed(config.steam, this.deps.env, now, timezone, fetchImpl)
    }
  }
}
