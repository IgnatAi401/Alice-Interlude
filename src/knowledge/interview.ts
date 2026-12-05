import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expandHome } from '../capabilities/skills'
import { calendarDayKey } from '../time'
import type { KnowledgeGap } from './gaps'

export interface InterviewConfig {
  /** Questions per story-local day; 0 turns the interview off. */
  maxPerDay: number
  /** How long the owner's answer is awaited, and how long a candidate's buttons stay valid. */
  candidateTtlHours: number
}

export const DEFAULT_INTERVIEW_CONFIG: InterviewConfig = { maxPerDay: 1, candidateTtlHours: 24 }

/** Built-in self-introduction questions; `heading` becomes the section title in interview/<YYYY-MM>.md. */
export const QUESTION_POOL: Array<{ id: string; heading: string; question: string }> = [
  { id: 'now', heading: '最近在做什么', question: '你最近主要在忙什么？' },
  { id: 'projects', heading: '在做的项目', question: '你现在手上有哪些项目？可以挑一个讲讲。' },
  { id: 'site', heading: '为什么做这个网站', question: '你当初为什么想做这个网站，还有我？' },
  { id: 'gear', heading: '常用设备和工具', question: '你平时用什么电脑、键盘和软件？' },
  { id: 'learning', heading: '最近在学的东西', question: '你最近在学什么新东西吗？' },
  { id: 'hobbies', heading: '爱好', question: '除了写代码，你平时喜欢干什么？' },
  { id: 'games', heading: '喜欢的游戏', question: '你喜欢玩什么游戏？最近在玩哪个？' },
  { id: 'anime', heading: '喜欢的动画和书', question: '有没有特别喜欢的动画、漫画或者书？' },
  { id: 'music', heading: '音乐', question: '你平时听什么音乐？' },
  { id: 'routine', heading: '日常作息', question: '你一天大概是怎么过的？' },
  { id: 'intro', heading: '想让访客知道的事', question: '如果有人来网站上问起你，你最想让他们知道哪一点？' },
  { id: 'contact', heading: '联系方式', question: '如果访客想联系你，可以告诉他们去哪里找你吗？' },
]

export type InterviewPick = { source: 'pool'; id: string; heading: string; question: string }
  | { source: 'gap'; topic: string; heading: string; question: string; count: number }

/** A gap asked by at least two visitors comes first; otherwise the next pool question not asked yet. */
export function pickQuestion(asked: string[], gaps: KnowledgeGap[]): InterviewPick | undefined {
  const gap = gaps.find(item => item.count >= 2)
  if (gap) return { source: 'gap', topic: gap.topic, heading: gap.topic, count: gap.count,
    question: `最近有 ${gap.count} 位访客问到「${gap.topic}」，这个我该怎么回答？` }
  const next = QUESTION_POOL.find(item => !asked.includes(item.id))
  return next ? { source: 'pool', ...next } : undefined
}

/** The open question, awaiting the owner's next message (runtime_meta kb.interview.open). */
export interface OpenInterview {
  heading: string; question: string; askedAt: string
  /** Script entries that carried the question; the answer counts only once one of them reached the owner. */
  entryIds?: number[]
}

/** An answer waiting to become a candidate; kept in runtime_meta until it does, so a failed draft is retried. */
export interface PendingAnswer { open: OpenInterview; answer: string; at: string; attempts: number }

export type CandidateStatus = 'pending' | 'applying' | 'written' | 'private'

/**
 * A knowledge draft waiting for the owner's button (table interlude_kb_candidate). Not a memory table:
 * nothing reads it into any context; only the button outcome reaches the knowledge base or a private fact.
 */
export interface KbCandidate {
  id: number
  storyId: string
  question: string
  heading: string
  text: string
  status: CandidateStatus
  createdAt: Date
  expiresAt: Date
  chatId?: string
  messageId?: string
  decidedAt?: Date
  /** interview/<file> it was appended to. */
  file?: string
}

export interface CandidateBackend {
  get(query: Record<string, unknown>, options?: Record<string, unknown>): Promise<KbCandidate[]>
  create(row: Omit<KbCandidate, 'id'>): Promise<KbCandidate>
  /** Conditional update on the single write queue: how many rows matched. */
  set(query: Record<string, unknown>, patch: Partial<KbCandidate>): Promise<number>
  /** Conditional delete: how many rows were removed. */
  remove(query: Record<string, unknown>): Promise<number>
}

/**
 * pending → applying → written | private, or deleted for [不要] and expiry. Every step is conditioned on
 * the previous status, so a second tap or a late tap changes nothing; a failed write returns to pending.
 */
export class CandidateStore {
  constructor(private db: CandidateBackend) {}

  create(input: { storyId: string; question: string; heading: string; text: string }, now: Date, ttlHours: number) {
    return this.db.create({ ...input, status: 'pending', createdAt: now, expiresAt: new Date(now.getTime() + ttlHours * 3_600_000) })
  }

  get(id: number) { return this.db.get({ id }).then(rows => rows[0]) }
  pending() { return this.db.get({ status: 'pending' }, { sort: { id: 'asc' } }) }
  attachMessage(id: number, chatId: string, messageId: string) { return this.db.set({ id }, { chatId, messageId }) }

  /** pending and unexpired → applying; false when this call did not make the change. */
  async claim(id: number, now: Date) {
    const row = await this.get(id)
    if (!row || row.status !== 'pending' || new Date(row.expiresAt).getTime() <= now.getTime()) return false
    return await this.db.set({ id, status: 'pending' }, { status: 'applying' }) > 0
  }

  finish(id: number, status: 'written' | 'private', now: Date, file?: string) {
    return this.db.set({ id, status: 'applying' }, { status, decidedAt: now, text: '', ...(file ? { file } : {}) })
  }

  /** The write failed: the owner may tap again. */
  release(id: number) { return this.db.set({ id, status: 'applying' }, { status: 'pending' }) }

  /** [不要]: no record is kept. */
  async discard(id: number, now: Date) {
    const row = await this.get(id)
    if (!row || row.status !== 'pending' || new Date(row.expiresAt).getTime() <= now.getTime()) return false
    return await this.db.remove({ id, status: 'pending' }) > 0
  }

  /** Pending past the deadline: removed, returned so their prompts can be closed. */
  async expireDue(now: Date) {
    const rows = await this.db.get({ status: 'pending', expiresAt: { $lte: now } })
    const expired: KbCandidate[] = []
    for (const row of rows) if (await this.db.remove({ id: row.id, status: 'pending' })) expired.push(row)
    return expired
  }

  /** A restart in the middle of a write: the file or fact may or may not exist, so the owner decides again. */
  recover() { return this.db.set({ status: 'applying' }, { status: 'pending' }) }
}

export function candidateText(row: Pick<KbCandidate, 'id' | 'question' | 'heading' | 'text' | 'expiresAt'>, withHelp = true) {
  return [
    `📝 知识库候选 #${row.id}`,
    `问题：${row.question}`,
    '',
    `## ${row.heading}`,
    row.text,
    ...(withHelp ? ['', `[写入知识库] 把上面这段原文追加到 interview/ 下的月度文件，访客回合可以检索到；[只私下记住] 存成一条只有你能看到的记忆；[不要] 直接删除。${formatHours(row.expiresAt)}`] : []),
  ].join('\n')
}

const formatHours = (expiresAt: Date) => `${Math.max(1, Math.round((new Date(expiresAt).getTime() - Date.now()) / 3_600_000))} 小时内有效。`

/** Single line headings; body lines that look like a heading or frontmatter are escaped so the section stays one block. */
export function sanitizeHeading(value: string) {
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').replace(/^#+\s*/, '').trim().slice(0, 80) || '采访'
}

export function sanitizeBody(value: string) {
  return value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .split('\n').map(line => /^\s*(#|---)/.test(line) ? `\\${line.trimStart()}` : line).join('\n').trim()
}

const FILE_LIMIT = 45 * 1024

/**
 * Appends the previewed text to interview/<YYYY-MM>.md (a new -2, -3 file once one nears the 50 KB read
 * limit). The knowledge directory must exist; interview/ and the target must not be links. Written to a
 * hidden temporary file and renamed, so a failed write leaves the old file intact.
 */
export async function appendInterview(dir: string, heading: string, text: string, now: Date, timezone: string) {
  const root = await realpath(expandHome(dir))
  const folder = join(root, 'interview')
  const info = await lstat(folder).catch(() => undefined)
  if (info && !info.isDirectory()) throw new Error('interview 不是普通目录')
  if (!info) await mkdir(folder)
  const day = calendarDayKey(now, timezone), month = day.slice(0, 7)
  const section = `\n## ${sanitizeHeading(heading)}\n\n${sanitizeBody(text)}\n`
  for (let part = 1; part < 100; part++) {
    const name = part === 1 ? `${month}.md` : `${month}-${part}.md`
    const file = join(folder, name)
    const existing = await lstat(file).catch(() => undefined)
    if (existing && !existing.isFile()) throw new Error(`${name} 不是普通文件`)
    let current = existing ? await readFile(file, 'utf8') : `---\ntitle: 主人采访 ${month}\nupdated: ${day}\n---\n`
    if (Buffer.byteLength(current) + Buffer.byteLength(section) > FILE_LIMIT) continue
    current = current.replace(/^(---\n[\s\S]*?^updated:).*$/m, `$1 ${day}`)
    const temp = join(folder, `.${name}.${process.pid}.tmp`)
    try {
      await writeFile(temp, current.replace(/\n*$/, '\n') + section, 'utf8')
      await rename(temp, file)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined)
      throw error
    }
    return `interview/${name}`
  }
  throw new Error('本月采访文件过多')
}
