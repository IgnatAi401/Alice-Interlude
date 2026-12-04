import { createHash } from 'node:crypto'
import { access, appendFile, chmod, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { calendarDayKey } from '../time'

/**
 * 人可读档案 data/journal/（roadmap 4.11）：访客对话逐条追加，剧情概要按月追加。
 * 只追加、不进模型上下文、不经 HTTP 提供（S17）。写入失败只记 warn，不影响回合。
 */

export interface JournalLine { at: Date; speaker: string; text: string }
export interface JournalOptions { dir: string; enabled: boolean; timezone: string; warn?: (message: string) => void }
interface IndexEntry { name: string; label: string; kind: string; first: string; last: string; count: number }

const MASK = '[已遮蔽]'
/** The only entries archive() moves: journal.dir may be shared with other data, which must stay put. */
const OWNED = new Set(['visitors', 'story', 'index.json', 'INDEX.md'])
const ownedName = (name: string) => OWNED.has(name) || /^(index\.json|INDEX\.md)\.tmp$/.test(name)
/** g_ codes are credentials; 8-char keys from the code alphabet with a digit, or all upper case, look like passwords. */
const GUEST_CODE = /g_[A-Za-z0-9_-]{22}/g
const KEY_LIKE = /(?<![A-Za-z0-9_])[2-9A-HJKMNP-Za-hjkmnp-z]{8}(?![A-Za-z0-9_])/g

/** Mask guest codes and password-like keys; also applied to names before they reach index.json. */
export function journalMask(value: string) {
  return value
    .replace(GUEST_CODE, MASK)
    .replace(KEY_LIKE, token => /\d/.test(token) || token === token.toUpperCase() ? MASK : token)
}

/** Fold newlines, mask credentials and escape Markdown so visitor text cannot change the file structure. */
export function journalText(value: string) {
  return journalMask(value)
    .replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ')
    .replace(/[\\`*_[\]<>#|~]/g, '\\$&')
    .trim()
}

/** File stem and the label shown in the file; a guest code is replaced by a hash so the file never holds it. */
export function journalTarget(key: string) {
  const [platform, ...rest] = key.split(':')
  const id = rest.join(':')
  const safe = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, '_')
  if (platform === 'web' && id.startsWith('g_')) {
    const hash = createHash('sha256').update(id).digest('hex').slice(0, 10)
    return { stem: `web-g-${hash}`, label: `web:g-${hash}`, kind: '访客模式' }
  }
  if (platform === 'web') return { stem: `web-${safe(id)}`, label: key, kind: '正式码' }
  if (platform === 'tg-group') return { stem: `group-${safe(id)}`, label: key, kind: '群聊' }
  return { stem: `tg-${safe(id)}`, label: key, kind: 'TG 私聊' }
}

export class Journal {
  /** Bumped by archive(): appends queued before a purge are dropped instead of writing old content back. */
  private generation = 0
  private queues = new Map<string, Promise<void>>()
  private lastDay = new Map<string, string>()
  private dirReady?: Promise<void>

  constructor(private options: JournalOptions) {}

  get enabled() { return this.options.enabled }
  private get root() { return this.options.dir }
  private visitorPath(stem: string) { return join(this.root, 'visitors', `${stem}.md`) }

  /** One visitor-file line (a visitor message or a message Alice actually sent). */
  message(key: string, name: string, line: JournalLine) {
    const target = journalTarget(key)
    this.enqueue(target.stem, async () => {
      const path = this.visitorPath(target.stem)
      const header = await this.ensureHeader(path, target, name, line.at)
      await this.appendLine(path, target.stem, header, line.at, `${this.clock(line.at)} ${journalText(line.speaker)}：${journalText(line.text)}`)
      await this.touchIndex(target, name, line.at, 1)
    })
  }

  rename(key: string, name: string, at: Date) {
    const target = journalTarget(key)
    this.enqueue(target.stem, async () => {
      const path = this.visitorPath(target.stem)
      const header = await this.ensureHeader(path, target, name, at)
      await this.appendLine(path, target.stem, header, at, `${this.clock(at)} 改名为 ${journalText(name)}`)
      await this.touchIndex(target, name, at, 0)
    })
  }

  /** Story summary: one monthly file, append-only and not rebuildable (scene summaries are later overwritten). */
  story(title: string, body: string, at: Date) {
    const month = calendarDayKey(at, this.options.timezone).slice(0, 7)
    this.enqueue(`story:${month}`, async () => {
      const path = join(this.root, 'story', `${month}.md`)
      const exists = await access(path).then(() => true, () => false)
      const head = exists ? '' : `# 剧情概要 ${month}\n`
      await this.append(path, `${head}\n### ${this.dateTime(at)} ${title}\n\n${journalText(body)}\n`)
    })
  }

  /** Replace one visitor file from database rows; written to a temporary file first. */
  async rebuild(key: string, name: string, lines: JournalLine[]) {
    const target = journalTarget(key)
    await this.run(target.stem, async () => {
      const path = this.visitorPath(target.stem)
      if (!lines.length) {
        await rm(path, { force: true })
        await this.updateIndex(index => { delete index[target.stem] })
        this.lastDay.delete(target.stem)
        return
      }
      let text = this.header(target, name, lines[0].at), day = ''
      for (const line of lines) {
        const lineDay = calendarDayKey(line.at, this.options.timezone)
        if (lineDay !== day) { text += `\n## ${lineDay}\n`; day = lineDay }
        text += `- ${this.clock(line.at)} ${journalText(line.speaker)}：${journalText(line.text)}\n`
      }
      const temp = `${path}.tmp`
      await this.ensureDirs()
      await writeFile(temp, text, { mode: 0o600 })
      await rename(temp, path)
      this.lastDay.set(target.stem, day)
      await this.updateIndex(index => {
        index[target.stem] = { name, label: target.label, kind: target.kind, first: lines[0].at.toISOString(), last: lines.at(-1)!.at.toISOString(), count: lines.length }
      })
    })
  }

  /** /visitor.forget: the visitor file and its index line go away. */
  async forget(key: string) {
    const target = journalTarget(key)
    await this.run(target.stem, async () => {
      await rm(this.visitorPath(target.stem), { force: true })
      this.lastDay.delete(target.stem)
      await this.updateIndex(index => { delete index[target.stem] })
    })
  }

  /** Clearing the story moves the journal's own files to archive/<time>/ instead of deleting them. */
  async archive(now = new Date()) {
    if (!this.enabled) return undefined
    this.generation++
    await Promise.allSettled([...this.queues.values()])
    const names = (await readdir(this.root).catch(() => [] as string[])).filter(ownedName)
    if (!names.length) return undefined
    const stamp = now.toISOString().replace(/[:.]/g, '-')
    const target = join(this.root, 'archive', stamp)
    await mkdir(target, { recursive: true, mode: 0o700 })
    for (const name of names) await rename(join(this.root, name), join(target, name))
    this.lastDay.clear()
    this.dirReady = undefined
    return target
  }

  private enqueue(file: string, task: () => Promise<void>) {
    if (!this.enabled) return
    void this.run(file, task).catch(error => this.options.warn?.(`journal 写入失败：${error instanceof Error ? error.message : String(error)}`))
  }

  /** Per-file queue; a task captured before archive() is skipped when it finally runs. */
  private run(file: string, task: () => Promise<void>) {
    if (!this.enabled) return Promise.resolve()
    const generation = this.generation
    const previous = this.queues.get(file) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(() => generation === this.generation ? task() : undefined)
    const settled = next.catch(() => undefined)
    this.queues.set(file, settled)
    void settled.then(() => { if (this.queues.get(file) === settled) this.queues.delete(file) })
    return next
  }

  private ensureDirs() {
    this.dirReady ??= (async () => {
      for (const dir of [this.root, join(this.root, 'visitors'), join(this.root, 'story')]) {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await chmod(dir, 0o700)
      }
    })().catch(error => { this.dirReady = undefined; throw error })
    return this.dirReady
  }

  private async append(path: string, text: string) {
    await this.ensureDirs()
    await appendFile(path, text, { mode: 0o600 })
  }

  private header(target: ReturnType<typeof journalTarget>, name: string, at: Date) {
    return `# ${journalText(name)}（${target.label}）\n首次来访 ${this.dateTime(at)} · ${target.kind}\n`
  }

  /** Returns the header to write when the file does not exist yet; otherwise loads its last day heading once. */
  private async ensureHeader(path: string, target: ReturnType<typeof journalTarget>, name: string, at: Date) {
    if (this.lastDay.has(target.stem)) return ''
    const existing = await readFile(path, 'utf8').catch(() => undefined)
    if (existing === undefined) return this.header(target, name, at)
    this.lastDay.set(target.stem, [...existing.matchAll(/^## (\d{4}-\d{2}-\d{2})$/gm)].at(-1)?.[1] ?? '')
    return ''
  }

  private async appendLine(path: string, stem: string, header: string, at: Date, line: string) {
    const day = calendarDayKey(at, this.options.timezone)
    const heading = this.lastDay.get(stem) === day ? '' : `\n## ${day}\n`
    await this.append(path, `${header}${heading}- ${line}\n`)
    this.lastDay.set(stem, day)
  }

  private async touchIndex(target: ReturnType<typeof journalTarget>, name: string, at: Date, messages: number) {
    await this.updateIndex(index => {
      const seen = index[target.stem]
      index[target.stem] = {
        name, label: target.label, kind: target.kind,
        first: seen?.first ?? at.toISOString(), last: at.toISOString(), count: (seen?.count ?? 0) + messages,
      }
    })
  }

  /** index.json holds the numbers; INDEX.md is regenerated from it after every change. */
  private updateIndex(change: (index: Record<string, IndexEntry>) => void) {
    return this.run('index', async () => {
      const path = join(this.root, 'index.json')
      const index = JSON.parse(await readFile(path, 'utf8').catch(() => '{}')) as Record<string, IndexEntry>
      change(index)
      for (const entry of Object.values(index)) entry.name = journalMask(entry.name)
      await this.ensureDirs()
      await writeFile(`${path}.tmp`, JSON.stringify(index, null, 1), { mode: 0o600 })
      await rename(`${path}.tmp`, path)
      const rows = Object.entries(index).sort(([, a], [, b]) => b.last.localeCompare(a.last))
        .map(([stem, entry]) => `| ${journalText(entry.name)} | ${entry.label} | ${entry.kind} | ${this.dateTime(new Date(entry.first))} | ${this.dateTime(new Date(entry.last))} | ${entry.count} | [打开](visitors/${stem}.md) |`)
      const text = ['# 访客列表', '', '| 名字 | 标识 | 类型 | 首次来访 | 最近来访 | 消息数 | 文件 |', '| --- | --- | --- | --- | --- | --- | --- |', ...rows, ''].join('\n')
      await writeFile(join(this.root, 'INDEX.md.tmp'), text, { mode: 0o600 })
      await rename(join(this.root, 'INDEX.md.tmp'), join(this.root, 'INDEX.md'))
    })
  }

  private clock(at: Date) {
    return new Intl.DateTimeFormat('en-GB', { timeZone: this.options.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at)
  }

  private dateTime(at: Date) { return `${calendarDayKey(at, this.options.timezone)} ${this.clock(at)}` }
}
