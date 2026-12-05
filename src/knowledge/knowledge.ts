import { DatabaseSync } from 'node:sqlite'
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { expandHome } from '../capabilities/skills'
import { buildFtsQuery } from '../memory/fts'
import type { OwnerProfile, OwnerProfileSection } from '../types'
import { DEFAULT_FEEDS_CONFIG, type FeedsConfig } from './feeds'
import { DEFAULT_INTERVIEW_CONFIG, type InterviewConfig } from './interview'

export interface KnowledgeConfig {
  /** Outside the repo like skills; only the owner writes here (S15). */
  dir: string
  /** Searched sections per turn besides about.md. */
  topK: number
  /** Characters of <owner_profile> per turn, about.md included. */
  maxChars: number
  /** Public sources imported daily into feeds/ (roadmap 4.10.5); every source off by default. */
  feeds: FeedsConfig
  /** Owner interview (roadmap 4.10.6). */
  interview: InterviewConfig
}

export const DEFAULT_KNOWLEDGE_CONFIG: KnowledgeConfig = {
  dir: '~/AliceWorkspace/profile', topK: 4, maxChars: 3_000, feeds: DEFAULT_FEEDS_CONFIG, interview: DEFAULT_INTERVIEW_CONFIG,
}

// Read limits (roadmap 4.10.3): the directory is trusted for content, not for size or shape.
const MAX_FILE_BYTES = 50 * 1024
const MAX_TOTAL_BYTES = 500 * 1024
const MAX_FILES = 200
const MAX_DEPTH = 3
const SECTION_CHARS = 1_000
const ABOUT = 'about.md'
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu

export interface KnowledgeFileInfo { path: string; title: string; updated: string; sections: number; bytes: number }
export interface KnowledgeStatus { dir: string; exists: boolean; about: boolean; files: KnowledgeFileInfo[]; warnings: string[] }

interface FileState { stamp: string; info: KnowledgeFileInfo }

/**
 * The owner's knowledge base (roadmap 4.10): Markdown files the owner wrote, cut into `##` sections and
 * indexed in an in-memory FTS5 trigram table. Nothing a model outputs is ever written here; the index is
 * rebuilt from the files, compared by modification time and size before each use.
 */
export class KnowledgeBase {
  private readonly db = new DatabaseSync(':memory:')
  private files = new Map<string, FileState>()
  private about = ''
  private warnings: string[] = []
  private exists = false
  private dirKey = ''
  private pending: Promise<void> = Promise.resolve()
  private fallbackWarned = ''

  constructor(private config: () => KnowledgeConfig, private warn: (message: string) => void = () => {}) {
    this.db.exec(`CREATE VIRTUAL TABLE kb USING fts5(path UNINDEXED, title UNINDEXED, updated UNINDEXED, heading, body, tokenize='trigram')`)
  }

  /** Serialized, so parallel turns never index the same file twice. */
  refresh(force = false) {
    const run = this.pending.then(() => this.scan(force))
    this.pending = run.catch(() => {})
    return run
  }

  /** `fallback` is memory.publicOwnerProfile, so /kb can tell when it is cut too. */
  async status(fallback = ''): Promise<KnowledgeStatus> {
    await this.refresh()
    const cut = this.about ? '' : fallbackWarning(fallback, this.config().maxChars)
    return { dir: expandHome(this.config().dir), exists: this.exists, about: !!this.about, files: [...this.files.values()].map(file => file.info), warnings: [...this.warnings, ...cut ? [cut] : []] }
  }

  /**
   * The <owner_profile> content for one turn: about.md (or the fallback text when it is missing) and the
   * sections that best match the recent conversation, within maxChars.
   */
  async profileFor(queryTexts: string[], fallback = ''): Promise<OwnerProfile | undefined> {
    await this.refresh()
    const { topK, maxChars } = this.config()
    if (!this.about) {
      // Scan warnings cover about.md; the fallback lives in config.yaml, so it is checked here, once per change.
      const cut = fallbackWarning(fallback, maxChars)
      if (cut && cut !== this.fallbackWarned) this.warn(`知识库：${cut}`)
      this.fallbackWarned = cut
    }
    const about = (this.about || fallback.trim()).slice(0, maxChars)
    let budget = maxChars - about.length
    const sections: OwnerProfileSection[] = []
    const query = buildFtsQuery(queryTexts.filter(Boolean).join('\n'))
    if (topK > 0 && budget > 100) {
      const rows = query ? this.db.prepare('SELECT path, title, updated, heading, body FROM kb WHERE kb MATCH ? ORDER BY rank LIMIT ?')
        .all(query, topK) as Array<Record<string, string>> : []
      const picked = new Set(rows.map(row => `${row.path}\u0000${row.heading}\u0000${row.body}`))
      if (rows.length < topK) {
        for (const row of this.bigramMatches(queryTexts.join('\n'), topK)) {
          if (rows.length >= topK) break
          const key = `${row.path}\u0000${row.heading}\u0000${row.body}`
          if (!picked.has(key)) { picked.add(key); rows.push(row) }
        }
      }
      for (const row of rows) {
        if (budget < 100) break
        const text = row.body.slice(0, Math.min(SECTION_CHARS, budget))
        budget -= text.length
        sections.push({ source: row.path, title: row.title, ...(row.heading ? { section: row.heading } : {}), ...(row.updated ? { updated: row.updated } : {}), text })
      }
    }
    return about || sections.length ? { about, sections } : undefined
  }

  /**
   * Trigrams miss two-character Chinese words (键盘, 游戏), so sections the FTS query did not reach are scored
   * by query bigrams weighted by rarity; a bigram found in most sections (主人) counts for nothing.
   */
  private bigramMatches(text: string, limit: number) {
    const grams = new Set<string>()
    for (const [run] of text.matchAll(CJK_RUN)) for (let index = 0; index + 2 <= run.length; index++) grams.add(run.slice(index, index + 2))
    if (!grams.size) return []
    const rows = this.db.prepare('SELECT path, title, updated, heading, body FROM kb').all() as Array<Record<string, string>>
    const docs = rows.map(row => `${row.heading}\n${row.body}`)
    const weights = new Map<string, number>()
    for (const gram of grams) {
      const df = docs.filter(doc => doc.includes(gram)).length
      if (df && df <= Math.max(1, rows.length / 2)) weights.set(gram, Math.log(1 + rows.length / df))
    }
    return rows.map((row, index) => ({ row, score: [...weights].reduce((sum, [gram, weight]) => sum + (docs[index].includes(gram) ? weight : 0), 0) }))
      .filter(item => item.score > 0).sort((left, right) => right.score - left.score).slice(0, limit).map(item => item.row)
  }

  private async scan(force: boolean) {
    const dir = expandHome(this.config().dir)
    let root: string
    try {
      root = await realpath(dir)
      if (!(await lstat(root)).isDirectory()) throw new Error('not a directory')
    } catch {
      if (this.exists || this.files.size) this.clear()
      this.exists = false
      return
    }
    if (force || this.dirKey !== root) { this.clear(); this.dirKey = root }
    this.exists = true
    const warnings: string[] = []
    const found = await listMarkdown(root, warnings)
    const next = new Map<string, { file: string; stamp: string; bytes: number }>()
    let total = 0
    for (const item of found) {
      if (next.size >= MAX_FILES) { warnings.push(`文件超过 ${MAX_FILES} 个，其余忽略`); break }
      if (item.bytes > MAX_FILE_BYTES) { warnings.push(`${item.path} 超过 50 KB，已忽略`); continue }
      if (total + item.bytes > MAX_TOTAL_BYTES) { warnings.push(`${item.path} 使总量超过 500 KB，已忽略`); continue }
      total += item.bytes
      next.set(item.path, item)
    }
    for (const path of [...this.files.keys()]) if (!next.has(path)) this.remove(path)
    if (!next.has(ABOUT)) this.about = ''
    for (const [path, item] of next) {
      if (this.files.get(path)?.stamp === item.stamp) continue
      this.remove(path)
      // Re-check the resolved path right before reading: a file swapped for a link meanwhile is skipped.
      const text = await readInside(root, item.file)
      if (text === undefined) { warnings.push(`${path} 无法读取或不在目录内，已忽略`); continue }
      const doc = parseDocument(text, path)
      if (path === ABOUT) {
        this.about = doc.sections.map(section => section.heading ? `## ${section.heading}\n${section.body}` : section.body).join('\n\n').trim()
      } else {
        const insert = this.db.prepare('INSERT INTO kb (path, title, updated, heading, body) VALUES (?, ?, ?, ?, ?)')
        for (const section of doc.sections) insert.run(path, doc.title, doc.updated, section.heading, section.body)
      }
      this.files.set(path, { stamp: item.stamp, info: { path, title: doc.title, updated: doc.updated, sections: path === ABOUT ? 1 : doc.sections.length, bytes: item.bytes } })
    }
    // Anything past these limits is silently dropped from <owner_profile>, so say so.
    const { maxChars } = this.config()
    if (this.about.length > maxChars) warnings.push(`about.md 有 ${this.about.length} 字，超过 knowledge.maxChars（${maxChars}），超出部分不会给模型`)
    else if (this.about && maxChars - this.about.length < 100) warnings.push(`about.md 占满了 knowledge.maxChars（${maxChars}），检索到的片段放不下`)
    const long = this.db.prepare('SELECT path, heading, length(body) AS size FROM kb WHERE length(body) > ? ORDER BY path').all(SECTION_CHARS) as Array<{ path: string; heading: string; size: number }>
    for (const row of long) warnings.push(`${row.path}「${row.heading || '开头'}」有 ${row.size} 字，每块只用前 ${SECTION_CHARS} 字`)
    // Warn once per change, not on every turn.
    if (warnings.join('\n') !== this.warnings.join('\n')) for (const warning of warnings) this.warn(`知识库：${warning}`)
    this.warnings = warnings
  }

  private remove(path: string) {
    this.db.prepare('DELETE FROM kb WHERE path = ?').run(path)
    this.files.delete(path)
    if (path === ABOUT) this.about = ''
  }

  private clear() {
    this.db.exec('DELETE FROM kb')
    this.files.clear()
    this.about = ''
  }
}

function fallbackWarning(fallback: string, maxChars: number) {
  const size = fallback.trim().length
  return size > maxChars ? `没有 about.md，改用的 memory.publicOwnerProfile 有 ${size} 字，只有前 ${maxChars} 字会给模型` : ''
}

/** Plain .md files under root, no hidden entries, never through a symbolic link. Sorted for a stable order. */
async function listMarkdown(root: string, warnings: string[]) {
  const result: Array<{ path: string; file: string; stamp: string; bytes: number }> = []
  const walk = async (dir: string, depth: number) => {
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (entry.name.startsWith('.')) continue
      const file = join(dir, entry.name)
      const path = relative(root, file).split(sep).join('/')
      if (entry.isSymbolicLink()) { warnings.push(`${path} 是符号链接，已忽略`); continue }
      if (entry.isDirectory()) { if (depth < MAX_DEPTH) await walk(file, depth + 1); continue }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue
      const info = await lstat(file).catch(() => undefined)
      if (!info?.isFile()) continue
      result.push({ path, file, stamp: `${info.mtimeMs}:${info.size}`, bytes: info.size })
    }
  }
  await walk(root, 0)
  return result
}

async function readInside(root: string, file: string) {
  try {
    const real = await realpath(file)
    if (!real.startsWith(root + sep) || !(await lstat(real)).isFile()) return undefined
    const text = await readFile(real, 'utf8')
    return Buffer.byteLength(text) > MAX_FILE_BYTES ? undefined : text
  } catch { return undefined }
}

/** Frontmatter title/updated, then the body cut at `## ` headings; text before the first heading is its own section. */
export function parseDocument(text: string, path: string) {
  let body = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n')
  const meta: Record<string, string> = {}
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(body)
  if (match) {
    body = body.slice(match[0].length)
    for (const line of match[1].split('\n')) {
      const pair = /^(title|updated)\s*:\s*(.*)$/.exec(line)
      if (pair) meta[pair[1]] = pair[2].trim().replace(/^(['"])(.*)\1$/, '$2').slice(0, 100)
    }
  }
  const sections: Array<{ heading: string; body: string }> = []
  let current = { heading: '', lines: [] as string[] }
  const flush = () => {
    const content = current.lines.join('\n').trim()
    if (content || current.heading) sections.push({ heading: current.heading, body: content })
  }
  for (const line of body.split('\n')) {
    const heading = /^##\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading && !line.startsWith('###')) { flush(); current = { heading: heading[1].slice(0, 100), lines: [] } } else current.lines.push(line)
  }
  flush()
  const firstHeading = /^#\s+(.+)$/m.exec(sections[0]?.body ?? '')?.[1]
  return { title: meta.title || firstHeading?.trim() || path.replace(/\.md$/i, ''), updated: meta.updated ?? '', sections: sections.filter(section => section.body) }
}
