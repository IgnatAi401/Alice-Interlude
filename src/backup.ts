import { chmod, mkdir, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { Storage } from './database'
import { calendarDayKey } from './time'

export const BACKUP_KEEP = 14
const NAME = /^interlude-(\d{4}-\d{2}-\d{2})\.sqlite$/

/**
 * Daily online backup (roadmap 阶段 6). At most one file per local day:
 * an existing file for today means the day is done, so restarts and the
 * hourly check never repeat it. A Mac asleep at midnight catches up at the
 * next check. Backups hold visitor records, so the folder is owner-only.
 */
export async function dailyBackup(storage: Storage, dir: string, timezone: string, now = new Date(), keep = BACKUP_KEEP) {
  const day = calendarDayKey(now, timezone)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700)
  const existing = (await readdir(dir)).filter(name => NAME.test(name)).sort()
  const target = `interlude-${day}.sqlite`
  let created: string | undefined
  if (!existing.includes(target)) {
    // Write under a temporary name first so a crash never leaves a half file that looks complete.
    const temp = join(dir, `.${target}.tmp`)
    await rm(temp, { force: true })
    await storage.backup(temp)
    await chmod(temp, 0o600)
    await rename(temp, join(dir, target))
    existing.push(target)
    created = target
  }
  // Names sort by date; keep the newest `keep` files.
  const removed = existing.sort().slice(0, Math.max(0, existing.length - keep))
  for (const name of removed) await rm(join(dir, name), { force: true })
  return { created, removed }
}
