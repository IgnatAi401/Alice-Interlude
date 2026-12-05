import { mkdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { resolveConfig } from './config'
import { missingKeyEnv } from './llm/config'
import { InterludeService } from './service'
import { Runtime } from './runtime'
import { Storage } from './database'
import { commandMenu, registerCommands } from './commands'
import { assertMacOS, readTelegramEnvironment, TelegramBot, telegramPrivateEvent } from './adapters/telegram-private'
import { admitInbound, routeInbound } from './router/router'
import type { AdapterInboundEvent } from './router/events'
import { BUSY_REPLY, QUOTA_REPLY, UNAVAILABLE_REPLY } from './router/quota'
import { WebServer } from './adapters/web'
import { runMigrations } from './memory/migrate'
import { dailyBackup } from './backup'

export async function loadConfig(path = resolve('config.yaml')) {
  let text: string
  try { text = await readFile(path, 'utf8') } catch {
    throw new Error('无法读取 config.yaml；请复制 config.example.yaml 并填写角色设定。')
  }
  let input: unknown
  try { input = parseYaml(text) } catch (error) {
    throw new Error(`config.yaml 格式错误：${error instanceof Error ? error.message : String(error)}`)
  }
  const config = resolveConfig(input, process.env)
  if (!config.storyDefaults.characterProfile.trim()) throw new Error('请填写 storyDefaults.characterProfile。')
  return config
}

export async function start() {
  assertMacOS()
  const env = readTelegramEnvironment()
  const config = await loadConfig()
  const missingKeys = missingKeyEnv(config.routing!)
  if (missingKeys.length) throw new Error(`请填写环境变量 ${missingKeys.join('、')}。`)
  if (config.routing!.source === 'llm' && Object.keys(process.env).some(name => /^LLM_(?!API_KEY$)/.test(name) && process.env[name]?.trim())) {
    console.info('已配置 llm 段：LLM_* 中的模型地址、模型名和识图设置不再生效（温度、输出上限、超时仍按原配置）。')
  }
  await mkdir(resolve('data'), { recursive: true })
  const storage = new Storage(resolve('data/interlude.sqlite'))
  await runMigrations(storage)
  const runtime = new Runtime(storage, config.logging.level === 'debug')
  const bot = new TelegramBot(env, storage, config.routing!.vision)
  runtime.bots.push(bot)
  const service = new InterludeService(runtime, config, env)
  if (!config.blindMode?.enabled) registerCommands(runtime, service)
  // At most one "no model now" notice per chat per hour; "busy" passes in minutes, so every 5 minutes.
  const unavailableNotices = new Map<string, number>()
  const firstUnavailableNotice = (key: string, windowMs = 3_600_000) => {
    const last = unavailableNotices.get(key) ?? 0
    if (Date.now() - last < windowMs) return false
    unavailableNotices.set(key, Date.now())
    return true
  }
  // Every private and web message goes through the router: tier first, then the daily quota (owner exempt).
  const receive = async (adapterEvent: AdapterInboundEvent) => {
    const event = routeInbound(adapterEvent, { ownerChatId: env.ownerChatId })
    // Checked before the quota, so a visitor turn that no model could serve does not use up a daily turn (roadmap 12.5).
    if (event.tier !== 'owner') {
      const available = await service.llm.availability('visitor-chat', 'session')
      if (!available.ok) return { unavailable: Math.max(60, Math.ceil(((available.retryAt || Date.now() + 3_600_000) - Date.now()) / 1000)) }
      // Visitor queue full (roadmap 5.7.3): refused before the quota, so the turn is not counted. The owner never queues.
      if (!service.acceptsVisitorTurn(event.participantKey)) return 'busy' as const
    }
    if (!admitInbound(event, service.quota)) {
      if (event.tier !== 'owner') service.releaseVisitorHold(event.participantKey)
      return 'limited' as const
    }
    const accepted = await service.receive(event).catch(error => {
      if (event.tier !== 'owner') service.releaseVisitorHold(event.participantKey)
      throw error
    })
    if (!accepted && event.tier !== 'owner') {
      service.quota.refund(event.receivedAt)
      service.releaseVisitorHold(event.participantKey)
    }
    return accepted
  }
  // Always built so /web can open the port at runtime; it listens only while the switch is on.
  const web = new WebServer(config.web!, storage, {
    // Every web request is routed like any other event; resolveTier can only return 'public' for it.
    receive,
    quotaResetSeconds: () => service.quota.secondsUntilReset(),
    reviewName: name => service.reviewVisitorName(name),
    timezone: config.storyDefaults.timezone,
    characterName: config.storyDefaults.characterName,
    visitorTtlDays: config.memory?.visitorTtlDays ?? 0,
    renamed: (visitorId, name) => service.journalRename(visitorId, name),
    revoked: visitorId => service.revokeWebVisitor(visitorId),
  })
  service.attachWeb(web)
  // Daily backup: checked at startup and hourly; the file for the local day makes it once a day.
  let backupRunning: Promise<void> | undefined
  const runBackup = () => {
    backupRunning ??= dailyBackup(storage, resolve('data/backups'), config.storyDefaults.timezone)
      .then(result => { if (result.created) console.info(`数据库已备份：data/backups/${result.created}`) })
      .catch(error => console.warn(`数据库备份失败：${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { backupRunning = undefined })
  }
  runBackup()
  runtime.setInterval(runBackup, 60 * 60 * 1000)
  let stopPromise: Promise<void> | undefined
  const stop = () => stopPromise ??= (async () => {
    bot.stop()
    await web.stop()
    try { await runtime.stop() } finally {
      // An in-flight backup still reads the database, so it finishes before close.
      try { await service.shutdown() } finally { await backupRunning; storage.close() }
    }
  })()
  const signalHandler = () => { void stop().catch(() => { process.exitCode = 1 }) }
  process.once('SIGINT', signalHandler)
  process.once('SIGTERM', signalHandler)
  try {
    if (config.browser?.enabled) {
      const puppeteer = await import('puppeteer-core')
      const browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
      if (runtime.stopped) { await browser.close(); return }
      runtime.puppeteer = { page: () => browser.newPage(), close: () => browser.close() }
    }
    if (runtime.stopped) return
    if (service.switches.get('web')) {
      try {
        await web.start()
        console.info(`网站接口已在 http://127.0.0.1:${config.web!.port}${config.web!.basePath}/ 监听。`)
      } catch {
        // A busy port should not keep Telegram down; the owner can retry with /web on.
        console.warn(`网站接口启动失败（端口 ${config.web!.port} 可能被占用），继续运行 Telegram。`)
      }
    }
    console.info('正在连接 Telegram；按 Ctrl+C 停止。')
    await bot.setOwnerCommands(config.runtime.ignoreCommandMessages ? commandMenu(runtime) : []).catch(() => console.warn('Telegram 命令菜单设置失败，命令仍可手动输入。'))
    await bot.run(async session => {
      if (!service.canHandleSession(session) && !service.canHandleGroupSession(session)) return
      // Short menu names (/status) only count as commands for the owner; elsewhere they stay ordinary messages as before.
      const isCommand = /^[!/.]?interlude(?:[.\s]|$)/i.test(session.content.trim())
        || service.canManageSession(session) && runtime.hasCommand(session.content)
      if (isCommand && config.blindMode?.enabled) return
      if (isCommand && config.runtime.ignoreCommandMessages) {
        // Management commands are owner-only; other chats get no reply so the command set is not revealed.
        if (!service.canManageSession(session)) return
        // Confirmation prompts must leave polling free to receive the answer.
        void runtime.dispatchCommand(session)?.catch(() => console.warn('管理命令执行失败。'))
        return
      }
      if (session.isDirect) {
        if (!config.runtime.captureDirectMessages) return
        const event = telegramPrivateEvent(session)
        // One notice per chat per day; later messages that day are dropped silently.
        const result = await receive(event)
        if (result === 'limited' && service.quota.firstRefusal(event.participantKey)) await event.reply.send(QUOTA_REPLY).catch(() => undefined)
        if (typeof result === 'object' && firstUnavailableNotice(event.participantKey)) await event.reply.send(UNAVAILABLE_REPLY).catch(() => undefined)
        if (result === 'busy' && firstUnavailableNotice(`busy:${event.participantKey}`, 300_000)) await event.reply.send(BUSY_REPLY).catch(() => undefined)
      }
      else await service.receiveGroup(session)
    // Always subscribed: /tools can turn on mid-run, and handleCallback refuses approvals while it is off.
    }, callback => service.handleCallback(callback))
  } finally {
    await stop()
    process.removeListener('SIGINT', signalHandler)
    process.removeListener('SIGTERM', signalHandler)
  }
}

if (require.main === module) {
  void start().catch(error => {
    console.error(error instanceof Error ? error.message : '启动失败。')
    process.exitCode = 1
  })
}
