import { maskCredentials } from './logging'

/**
 * Recent warnings and errors, kept in memory for /doctor (roadmap 阶段 6). Only the rendered log line is kept,
 * which the owner could already read in the console; nothing is persisted, so a restart starts empty.
 */
export class RecentErrors {
  private items: Array<{ at: Date; level: 'error' | 'warn'; message: string }> = []

  constructor(private capacity = 20, private maxChars = 160) {}

  push(level: 'error' | 'warn', message: string, at = new Date()) {
    const text = maskCredentials(message).replace(/\s+/g, ' ').trim()
    this.items.push({ at, level, message: text.length > this.maxChars ? `${text.slice(0, this.maxChars)}…` : text })
    if (this.items.length > this.capacity) this.items.shift()
  }

  /** Newest first, only within the window. */
  recent(limit: number, windowMs = 24 * 3600_000, now = Date.now()) {
    return this.items.filter(item => now - item.at.getTime() <= windowMs).slice(-limit).reverse()
  }

  countSince(windowMs: number, now = Date.now()) {
    return this.items.filter(item => now - item.at.getTime() <= windowMs).length
  }
}
