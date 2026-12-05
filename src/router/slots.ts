/**
 * Concurrency slots for non-owner turns (roadmap 5.7.3, S11). Owner and background turns never come here.
 *
 * Each key is one visitor or group. A key holds at most one slot at a time, so a waiter whose key is still
 * running is skipped and the next key gets the slot; a key that just finished goes to the back. That is the
 * "按参与者轮流" fairness without a separate round-robin structure.
 */
export interface SlotLimits {
  concurrent: number
  queue: number
}

interface Waiter {
  key: string
  grant: (release: () => void) => void
}

/** A hold not turned into acquire() within this time (dropped message, failed receive) gives its place back. */
const HOLD_TTL_MS = 5 * 60_000

export class TurnSlots {
  private running = new Map<string, number>()
  private waiting: Waiter[] = []
  /**
   * Places taken at admission for keys that will acquire() later (after the merge window). Without them every
   * new visitor arriving in the same window would pass the check before any of them is queued.
   */
  private holds = new Map<string, number>()

  constructor(private readonly limits: () => SlotLimits, private readonly clock: () => number = Date.now) {}

  get active() { return [...this.running.values()].reduce((sum, count) => sum + count, 0) }
  get queued() { return this.waiting.length + this.holds.size }

  /** A new message for this key would get a turn (now or after waiting); false means answer "busy". Claims nothing. */
  accepts(key: string) {
    this.expireHolds()
    if (this.known(key)) return true
    return this.active + this.waiting.length + this.holds.size < this.concurrent() + this.queueLimit()
  }

  /**
   * accepts() and a claim in one synchronous step: true reserves a place for this key until its acquire()
   * (or releaseHold()). A key already running, waiting or holding needs no second place.
   */
  hold(key: string) {
    if (!this.accepts(key)) return false
    if (!this.known(key)) this.holds.set(key, this.clock() + HOLD_TTL_MS)
    return true
  }

  /** Gives back a hold that will not be acquired (the message was refused or merged elsewhere). */
  releaseHold(key: string) { this.holds.delete(key) }

  /** Resolves with a release function once a slot is free; release exactly once. Consumes this key's hold. */
  acquire(key: string): Promise<() => void> {
    this.holds.delete(key)
    return new Promise(resolve => {
      this.waiting.push({ key, grant: resolve })
      this.pump()
    })
  }

  private known(key: string) {
    return this.running.has(key) || this.holds.has(key) || this.waiting.some(waiter => waiter.key === key)
  }

  private expireHolds() {
    const now = this.clock()
    for (const [key, until] of this.holds) if (until <= now) this.holds.delete(key)
  }

  private concurrent() { return Math.max(1, Math.floor(this.limits().concurrent)) }
  private queueLimit() { return Math.max(0, Math.floor(this.limits().queue)) }

  private pump() {
    while (this.active < this.concurrent()) {
      const index = this.waiting.findIndex(waiter => !this.running.has(waiter.key))
      if (index < 0) return
      const [waiter] = this.waiting.splice(index, 1)
      this.running.set(waiter.key, (this.running.get(waiter.key) ?? 0) + 1)
      let released = false
      waiter.grant(() => {
        if (released) return
        released = true
        const left = (this.running.get(waiter.key) ?? 1) - 1
        if (left > 0) this.running.set(waiter.key, left)
        else this.running.delete(waiter.key)
        this.pump()
      })
    }
  }
}
