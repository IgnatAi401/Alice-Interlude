import { normalizeAudience } from './memory/audience'
import type { MemoryRef } from './memory/store'
import { INTERLUDE_VERSION } from './meta'
import { HtmlReply, Runtime, MessageSession as Session } from './runtime'
import { InterludeService } from './service'
import { StorySetting } from './types'
import { CALL_CATEGORIES, type CallCategory, type CallTag, type DataLevel } from './llm/types'

function missingSession(): never { throw new Error('管理命令只能在 Telegram 聊天中执行。') }

export function registerCommands(ctx: Runtime, service: InterludeService) {
  ctx.command('interlude', 'Interlude：私聊故事测试与管理命令')

  const startStoryFromConfig = async (session: Session) => {
    if (!requireManager(service, session)) return '无权限：手动启动共享主剧本只允许主人私聊。'
    const readiness = await service.storyStartReadiness(session)
    if (readiness.existing) return `当前已有 ${readiness.existing.setting.character.name} 的活动主剧本；请使用 /status 查看状态。`
    if (!readiness.ready) return formatStoryStartReadiness(readiness, 'config.yaml 档案尚未适合启动')
    const preview = readiness.preview
    const message = [
      '即将从当前 config.yaml 档案启动故事：',
      `主角：${preview.characterName}`,
      `角色设定：${preview.characterProfile ? '已填写' : '未填写'}`,
      `Perspective：${preview.perspective ? '已填写' : '未填写'}`,
      `世界与地点：${preview.world ? '已填写' : '未填写'}`,
      `时区：${preview.timezone}`,
      `主模型：${preview.model}`,
      `自动创建：${preview.autoCreate ? '开启（首次私聊通常无需手动启动）' : '关闭'}`,
      ...readiness.warnings.map(warning => `提示：${warning}`),
    ].filter(Boolean).join('\n')
    if (!await askConfirmation(session, `${message}\n确认从此档案启动吗？(y/n)`)) return '操作已取消。'
    const story = await service.createStory(session)
    const participant = await service.findParticipant(session, story)
    return `已从 config.yaml 档案启动 ${story.setting.character.name} 的共享主剧本，并加入 ${participant?.displayName || session.userId}。`
  }

  ctx.command('interlude.start', '检测 Alice 是否在线，并显示运行概况')
    .action(async ({ session = missingSession() }): Promise<HtmlReply | string> => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const story = await service.findStory(session)
      return { html: [
        `🟢 <b>Alice 在线</b>`,
        '',
        `<b>版本</b>　<code>${INTERLUDE_VERSION}</code>`,
        `<b>已运行</b>　${formatDuration(process.uptime())}`,
        `<b>本机时间</b>　${escapeHtml(new Date().toLocaleString('zh-CN', { hour12: false }))}`,
        `<b>故事</b>　${story ? `${escapeHtml(story.setting.character.name)}（${story.status === 'active' ? '运行中' : story.status === 'paused' ? '已暂停' : escapeHtml(story.status)}）` : '尚未创建'}`,
        `<b>模型</b>　<code>${escapeHtml(service.mainModelLabel())}</code>`,
        `<b>工具</b>　${service.toolsEnabled ? '开启' : '关闭'}　<b>网站接口</b>　${service.webRunning ? '开启' : '关闭'}`,
        '',
        '<i>发送 /help 查看全部命令。</i>',
      ].join('\n') }
    })

  ctx.command('interlude.help [name:string]', '查看全部命令的详细用法；带命令名时只看这一条')
    .action(async ({ session = missingSession() }, name): Promise<HtmlReply | string> => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      return helpReply(ctx, name)
    })

  ctx.command('interlude.doctor', '检查当前 config.yaml 档案、权限与模型是否适合启动故事')
    .action(async ({ session = missingSession() }) => {
      const report = formatStoryStartReadiness(await service.storyStartReadiness(session))
      if (!requireManager(service, session)) return report
      const stats = await service.storageStats()
      return `${report}\n\n数据库：${(stats.bytes / 1024 / 1024).toFixed(1)} MB（不含 WAL）；访客 ${stats.visitors} 位，网站身份 ${stats.webIdentities} 个。\n${await routeSummary(service)}\n${await healthSummary(service)}`
    })

  ctx.command('interlude.story.start', '管理员：从当前 config.yaml 档案手动启动第一份运行中故事')
    .action(async ({ session = missingSession() }) => startStoryFromConfig(session))


  ctx.command('interlude.setup <json:text>', '高级：用 JSON 单独修改当前故事设定；普通测试请优先在 config.yaml 填 storyDefaults')
    .action(async ({ session = missingSession() }, json) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限：管理命令只允许 ALICE_OWNER_CHAT_ID 对应的主人私聊。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      try {
        const patch = JSON.parse(json) as Partial<StorySetting>
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('设定必须是 JSON 对象。普通测试无需使用此命令。')
        const updated = await service.updateSetting(story, patch)
        return `已保存 ${updated.setting.character.name} 的当前故事设定。`
      } catch (error) {
        return `JSON 格式不正确：${(error as Error).message}`
      }
    })

  ctx.command('interlude.status', '查看当前故事是否启用、主角、游标和主动消息开关')
    .action(async ({ session = missingSession() }) => {
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      return [
        `主角：${story.setting.character.name}`,
        `关系人数：${(await service.participants(story.id)).length}`,
        `故事状态：${story.status}`,
        `已写到：${story.cursorAt.toISOString()}`,
        service.llm.routing.legacy
          ? `模型：${service.llm.routing.models[service.llm.routing.legacy.narrative].provider.baseUrl} / ${service.mainModelLabel()}（Messages 协议，thinking 关闭）`
          : `模型：${service.mainModelLabel()}`,
        `主人私聊工具：${service.toolsEnabled ? '开启' : '关闭'}（/tools）`,
        `网站接口：${service.webRunning ? '开启' : '关闭'}（/web）`,
        `今日非主人轮数：${service.quota.status().used} / ${service.quota.limit}（/quota）`,
        `允许主动可见消息：${service.config.runtime.allowProactiveMessages ? '开启' : '关闭'}`,
        `Agency Window：${service.config.agency?.enabled === false ? '关闭' : '开启'}（${story.state.agencyWindow?.activityLoad || '尚未建立'}）`,
      ].join('\n')
    })

  ctx.command('interlude.tools [state:string]', '查看或切换主人私聊工具（recall、read_skill、exec）；on 开启，off 关闭')
    .action(async ({ session = missingSession() }, state) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const on = parseSwitch(state)
      if (on === null) return '用法：/tools on 或 /tools off；不带参数查看当前状态。'
      if (on !== undefined) service.switches.set('tools', on)
      const enabled = service.toolsEnabled
      return on === undefined
        ? `主人私聊工具：${enabled ? '开启' : '关闭'}。`
        : enabled ? '已开启主人私聊工具。exec 的每条命令仍需你点按钮确认。' : '已关闭主人私聊工具；尚未执行的审批也不能再执行。'
    })

  ctx.command('interlude.web [state:string]', '查看或切换网站接口（访客 HTTP API）；on 开启，off 关闭')
    .action(async ({ session = missingSession() }, state) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const on = parseSwitch(state)
      if (on === null) return '用法：/web on 或 /web off；不带参数查看当前状态。'
      const address = `127.0.0.1:${service.config.web!.port}${service.config.web!.basePath}`
      if (on === undefined) return `网站接口：${service.webRunning ? `开启（${address}）` : '关闭'}。`
      try { await service.setWebEnabled(on) } catch (error) {
        return `网站接口开启失败：${(error as Error).message}（端口 ${service.config.web!.port} 可能被占用）。`
      }
      return on ? `已开启网站接口，监听 ${address}。访客对话都是 public 等级。` : '已关闭网站接口，端口已释放；访客的已有记录保留。'
    })

  ctx.command('interlude.quota [limit:string]', '查看或修改每日非主人轮数上限（API 访客、其他私聊、群聊发言）；主人不受限')
    .action(async ({ session = missingSession() }, limit) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const raw = limit?.trim()
      if (raw) {
        if (!/^\d{1,6}$/.test(raw)) return '用法：/quota 300；0 表示今天起暂停所有非主人回合。不带参数查看当前用量。'
        service.quota.setLimit(Number(raw))
      }
      const { used, limit: max } = service.quota.status()
      return `${raw ? '已修改。' : ''}今日非主人轮数：${used} / ${max}${used >= max ? '（已用完，明天零点重置）' : ''}。`
    })

  ctx.command('interlude.route [action:string] [first:string] [second:string]', '查看模型路由、冷却、额度与预算；probe 检查每个模型；spend 校准账单；pin 临时固定模型')
    .action(async ({ session = missingSession() }, action, first, second) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const usage = '用法：/route 查看；/route probe 检查每个模型；/route spend <美元> [provider] 记下本账期实际账单；/route pin <类别> <模型|auto> 临时固定（重启失效）。'
      if (action === 'spend') return routeSpend(service, first, second) ?? usage
      if (action === 'pin') return routePin(service, first, second) ?? usage
      if (action && action !== 'probe') return usage
      if (action === 'probe') {
        const results = await service.llm.probe()
        return ['模型检查结果：', ...results.map(result =>
          `${result.ok ? '✅' : '⚠️'} ${result.model}：${result.ok ? '正常' : `${result.configError ? '配置或密钥有误，' : ''}${result.detail}`}`)].join('\n')
      }
      return await routeReport(service)
    })

  ctx.command('interlude.kb', '查看主人知识库：目录、文件、块数和读取警告')
    .action(async ({ session = missingSession() }) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      return knowledgeReport(service, await service.knowledge.status())
    })

  ctx.command('interlude.kb.feeds', '立即抓取已开启的公开来源（GitHub、RSS、Bangumi、Steam）写入 feeds/')
    .action(async ({ session = missingSession() }) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      if (!service.feeds.enabled().length) return '没有开启任何来源：在 config.yaml 的 knowledge.feeds 里开启。'
      await service.feeds.run(new Date(), true)
      await service.knowledge.refresh()
      return feedLines(service).join('\n')
    })

  ctx.command('interlude.kb.interview', '现在就安排一个采访问题（不受每天次数和时间段限制）')
    .action(async ({ session = missingSession() }) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      return service.scheduleInterview(story, new Date(), true)
    })

  ctx.command('interlude.kb.gaps.clear', '清空访客知识缺口统计')
    .action(async ({ session = missingSession() }) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      service.gaps.clear()
      return '已清空知识缺口。'
    })

  ctx.command('interlude.kb.reload', '重建主人知识库索引（平时按文件修改时间和大小自动更新）')
    .action(async ({ session = missingSession() }) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      await service.knowledge.refresh(true)
      return `已重建。\n${await knowledgeReport(service, await service.knowledge.status())}`
    })

  ctx.command('interlude.pause', '暂停当前故事的自动处理，不删除任何记录')
    .action(async ({ session = missingSession() }) => changeStatus(service, session, 'paused'))

  ctx.command('interlude.resume', '恢复当前故事的自动处理')
    .action(async ({ session = missingSession() }) => changeStatus(service, session, 'active'))

  ctx.command('interlude.advance', '手动把故事补写到现在；用于测试自动生活推进')
    .action(async ({ session = missingSession() }) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      const messages = await service.advanceStory(story)
      await service.deliverMessages(story, messages, session)
      return messages.length ? '剧本已补写到现在，并已发送其中已经发生的可见角色消息。' : '剧本已补写到现在；这次没有发生可见角色消息。'
    })

  ctx.command('interlude.timeline [limit:number]', '查看最近剧本记录；limit 为条数，默认 10')
    .action(async ({ session = missingSession() }, limit = 10) => {
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      const participant = await service.findParticipant(session, story)
      const entries = (await service.recentEntries(story.id, Math.max(1, Math.min(limit * 3, 90))))
        .filter(entry => !entry.participantId || entry.participantId === participant?.id)
        .slice(-Math.max(1, Math.min(limit, 30)))
      if (!entries.length) return '当前故事还没有剧本记录。'
      return entries.map(entry => `[${entry.occurredAt.toISOString()}] ${entry.actor}/${entry.kind}: ${entry.content}`).join('\n')
    })

  ctx.command('interlude.memory [limit:number]', '查看与当前私聊相关、检索优先级最高的长期事实；limit 为条数，默认 10')
    .action(async ({ session = missingSession() }, limit = 10) => {
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      const participant = await service.findParticipant(session, story)
      const facts = await service.facts(story.id, Math.max(1, Math.min(limit, 30)), '', participant?.id)
      if (!facts.length) return '暂时还没有长期记忆；多进行一些对话并等待后台整理后再看。'
      return facts.map(fact => `f${fact.id} ${audienceMark(fact.audience)} [${fact.scope}/${fact.importance.toFixed(2)}] ${fact.content}`).join('\n')
    })

  ctx.command('interlude.context', '查看场景摘要、剧情弧线、人物变化覆写和长期事实')
    .action(async ({ session = missingSession() }) => {
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      const participant = await service.findParticipant(session, story)
      const [scene, arc, facts] = await Promise.all([
        service.activeScene(story.id), service.activeArc(story.id), service.facts(story.id, 8, '', participant?.id),
      ])
      return [
        `场景引子：${scene?.hook || '尚未整理'}`,
        `场景摘要：${scene?.summary || '尚未整理'}`,
        `剧情弧线：${arc?.title || '开场'} — ${arc?.summary || '尚未整理'}`,
        `当前关系：${participant?.displayName || session.userId}（${participant?.relationship || '未填写'}）`,
        `当前关系状态：${JSON.stringify(participant?.state ?? {})}`,
        `主角个体价值观 / 看待世界的方式：${story.setting.perspective || '未填写'}（当前 overlay：${story.state.settingOverlay?.perspective || '未形成'}）`,
        `主角全局变化：${JSON.stringify(story.state.settingOverlay ?? {})}`,
        `主体行动窗口：${JSON.stringify(story.state.agencyWindow ?? null)}`,
        `长期事实：${facts.length ? facts.map(fact => `[${fact.scope}/${fact.importance.toFixed(2)}] ${fact.content}`).join(' | ') : '暂无'}`,
      ].join('\n')
    })

  ctx.command('interlude.context.public', '管理员：查看访客与频道回合拿到的公开版场景、剧情弧、continuity 和人物变化')
    .action(async ({ session = missingSession() }) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      const { enabled, scene, arc, overlay } = await service.adminPublicLayer(story.id)
      const continuity = arc?.continuity
      return [
        `公开版生成：${enabled ? '开启' : '关闭（memory.publicDigestEnabled）'}`,
        `场景引子：${scene?.hook || '尚未生成'}`,
        `场景摘要：${scene?.summary || '尚未生成'}`,
        `剧情弧线：${arc?.title || '无'} — ${arc?.summary || '尚未生成'}`,
        `continuity：${continuity ? [continuity.current, ...continuity.next, ...continuity.recent, ...continuity.salient].filter(Boolean).join(' / ') : '尚未生成'}`,
        `氛围描述：${arc?.mood ? `[${arc.mood.direction}] ${arc.mood.description}` : '无'}`,
        `人物变化（来自公开提案）：${JSON.stringify(overlay)}`,
      ].join('\n')
    })

  ctx.command('interlude.compact', '立即整理一次当前故事的旧剧本；用于测试记忆压缩')
    .action(async ({ session = missingSession() }) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      const compacted = await service.compactStory(story)
      return compacted ? '已完成一次连续性记忆整理。' : '当前还没有达到需要整理的剧本量。'
    })

  ctx.command('interlude.script [limit:number]', '管理员：查看当前主剧本的最近原始条目，默认 20 条')
    .action(async ({ session = missingSession() }, limit = 20) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      const entries = await service.recentEntries(story.id, Math.max(1, Math.min(limit, 50)))
      if (!entries.length) return '当前主剧本还没有原始条目。'
      return entries.map(entry => `e${entry.id} ${audienceMark(entry.audience)} [${entry.occurredAt.toISOString()}] ${entry.actor}/${entry.kind}${entry.participantId ? `/${entry.participantId}` : ''}\n${entry.content}`).join('\n\n')
    })

  ctx.command('interlude.script.note <content:text>', '管理员：向剧本写入一条人工注记，不伪装成模型输出')
    .action(async ({ session = missingSession() }, content) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      return await service.addAdminScriptNote(story, content) ? '已写入管理员注记，后续压缩会将其纳入连续性。' : '注记为空，未写入。'
    })

  ctx.command('interlude.memory.facts [limit:number]', '管理员：列出长期事实及其编号，默认 20 条')
    .action(async ({ session = missingSession() }, limit = 20) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      const facts = await service.adminFacts(story.id, limit)
      if (!facts.length) return '当前没有有效的长期事实。'
      return facts.map(fact => `f${fact.id} ${audienceMark(fact.audience)} [${fact.scope}] 重要度=${fact.importance.toFixed(2)} 置信度=${fact.confidence.toFixed(2)} 未解决=${fact.unresolved}\n${fact.content}`).join('\n\n')
    })

  ctx.command('interlude.memory.add <scope:string> <content:text>', '管理员：手动添加长期事实；scope 为 character/world/relationship/event/promise')
    .action(async ({ session = missingSession() }, scope, content) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      if (!isFactScope(scope)) return 'scope 必须是 character、world、relationship、event 或 promise。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      return await service.addAdminFact(story, scope, content) ? '已添加高置信度长期事实。' : '事实内容为空，未添加。'
    })

  ctx.command('interlude.memory.forget <ref:string>', '管理员：删除一条记录；f12 事实标为失效，e34 剧本条目替换为占位符（会询问 y/n）')
    .action(async ({ session = missingSession() }, refText) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const ref = parseMemoryRef(refText)
      if (!ref) return MEMORY_REF_HELP
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      const label = formatMemoryRef(ref)
      if (ref.kind === 'entry') {
        const entry = await service.adminRecord(story.id, ref)
        if (!entry) return `未找到 ${label}。`
        if (!await askConfirmation(session, `即将把剧本条目 ${label} 替换为占位符，无法恢复：\n${clip(entry.content, 200)}\n确认执行吗？(y/n)`)) return '操作已取消。'
      }
      return await service.forgetAdminRecord(story.id, ref) ? `${label} 已删除${ref.kind === 'fact' ? '（保留为失效记录）' : ''}。` : `未找到有效的 ${label}。`
    })

  ctx.command('interlude.exec [id:number]', '管理员：查看最近的命令审批记录；带编号时显示该条的完整输出')
    .action(async ({ session = missingSession() }, id) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const status: Record<string, string> = {
        proposed: '未发出', pending: '待审批', running: '执行中', done: '已执行', denied: '已拒绝',
        expired: '已过期', cancelled: '已取消', interrupted: '被重启中断',
      }
      const time = (value?: Date) => value ? value.toISOString().slice(5, 16).replace('T', ' ') : '-'
      if (id !== undefined) {
        const row = Number.isInteger(id) ? await service.adminApproval(id) : undefined
        if (!row) return `没有审批 #${id}。`
        return [
          `审批 #${row.id}：${status[row.status] ?? row.status}`,
          `请求 ${time(row.requestedAt ?? row.createdAt)}　决定 ${time(row.decidedAt)}　结束 ${time(row.finishedAt)}`,
          ...(row.status === 'done' ? [`退出码 ${row.exitCode ?? '无'}${row.timedOut ? '（超时终止）' : ''}`] : []),
          `理由：${row.reason || '（未说明）'}`,
          '', row.command,
          ...(row.output !== undefined ? ['', '输出：', clip(row.output, 3_000) || '（无输出）'] : []),
        ].join('\n')
      }
      const rows = await service.adminApprovals(10)
      if (!rows.length) return '还没有命令审批记录。'
      return rows.map(row => `#${row.id} ${status[row.status] ?? row.status}${row.status === 'done' ? ` 退出码${row.exitCode ?? '无'}` : ''} · ${time(row.requestedAt ?? row.createdAt)} · ${clip(row.command.replace(/\s+/g, ' '), 80)}`).join('\n')
    })

  ctx.command('interlude.memory.search <query:text>', '管理员：全文搜索长期事实和剧本条目')
    .action(async ({ session = missingSession() }, query) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      if (!query?.trim()) return '请提供搜索词，例如 /memory_search 樱花'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      const { facts, entries } = await service.adminSearch(story.id, query)
      if (!facts.length && !entries.length) return '没有找到匹配的记录。'
      return [
        ...facts.map(fact => `f${fact.id} ${audienceMark(fact.audience)} [${fact.scope}] ${clip(fact.content, 200)}`),
        ...entries.map(entry => `e${entry.id} ${audienceMark(entry.audience)} [${entry.occurredAt.toISOString()}] ${entry.actor}/${entry.kind}: ${clip(entry.content, 200)}`),
      ].join('\n\n')
    })

  for (const audience of ['public', 'private'] as const) {
    const verb = audience === 'public' ? '公开（访客和频道可见）' : '设为私密（只有主人回合可见）'
    ctx.command(`interlude.memory.${audience} <ref:string>`, `管理员：把一条记录${verb}；f12 事实、e34 剧本条目`)
      .action(async ({ session = missingSession() }, refText) => {
        if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
        const ref = parseMemoryRef(refText)
        if (!ref) return MEMORY_REF_HELP
        const story = await requireStory(service, session)
        if (typeof story === 'string') return story
        const label = formatMemoryRef(ref)
        const result = await service.setAdminAudience(story.id, ref, audience)
        if (result === 'not-found') return `未找到有效的 ${label}。`
        if (result === 'visitor') return `${label} 属于访客，受众由程序固定，不能修改；如需删除请用 /memory_forget。`
        if (result === 'unchanged') return `${label} 已经是 ${audienceMark(audience)}。`
        const note = audience === 'public' && ref.kind === 'entry' ? '原文会出现在访客和频道回合的上下文中。' : ''
        return `${label} 已改为 ${audienceMark(audience)}。${note}`
      })
  }

  ctx.command('interlude.memory.visitors', '管理员：查看最近的访客（其他私聊和群聊）')
    .action(async ({ session = missingSession() }) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      const visitors = await service.adminVisitors(story.id)
      if (!visitors.length) return '最近的剧本中没有访客记录。'
      return visitors.map(visitor => [
        `👤${visitor.key}${visitor.displayName ? `（${visitor.displayName}）` : ''} 近期 ${visitor.count} 条，最后 ${visitor.last.occurredAt.toISOString()}`,
        `  ${visitor.last.actor}: ${clip(visitor.last.content, 120)}`,
      ].join('\n')).join('\n\n')
    })

  ctx.command('interlude.memory.visitor <key:string>', '管理员：查看某个访客的记录；key 形如 tg:123 或 tg-group:-100123')
    .action(async ({ session = missingSession() }, key) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      const records = key ? await service.adminVisitor(story.id, key) : undefined
      if (!records) return '访客标识无效，应形如 tg:123 或 tg-group:-100123（可用 /memory_visitors 查看）。'
      if (!records.entries.length && !records.facts.length) return `没有 ${records.audience} 的记录。`
      return [
        ...records.entries.map(entry => `e${entry.id} [${entry.occurredAt.toISOString()}] ${entry.actor}/${entry.kind}: ${clip(entry.content, 200)}`),
        ...(records.facts.length ? ['事实：', ...records.facts.map(fact => `f${fact.id} [${fact.scope}] ${clip(fact.content, 200)}`)] : []),
      ].join('\n')
    })

  ctx.command('interlude.visitor.forget <key:string>', '管理员：删除某个访客的全部记录（剧本、事实、网页聊天记录和 journal 文件）；执行前会询问 y/n')
    .action(async ({ session = missingSession() }, key) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      if (!key || !/^(?:visitor:)?(?:web|tg|tg-group):\S+$/.test(key.trim())) return '访客标识无效，应形如 web:v_ABCD2345、tg:123 或 tg-group:-100123（可用 /memory_visitors 查看）。'
      if (!await askConfirmation(session, `即将删除 ${key.trim()} 的剧本条目、事实、网页聊天记录和 journal 文件，无法恢复（数据库备份中的副本 14 天内轮换掉）。确认执行吗？(y/n)`)) return '操作已取消。'
      const result = await service.forgetVisitor(story.id, key)
      if (!result) return '访客标识无效。'
      return `已删除 ${result.audience} 的 ${result.removed} 条记忆类记录、${result.messages} 条网页聊天记录和 journal 文件。网站身份码仍可使用。`
    })

  ctx.command('interlude.journal.rebuild <key:string>', '管理员：从数据库重建某个访客的 journal 文件')
    .action(async ({ session = missingSession() }, key) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      if (!service.journal.enabled) return 'journal 已关闭（journal.enabled）。'
      if (!key || !/^(?:visitor:)?(?:web|tg|tg-group):\S+$/.test(key.trim())) return '访客标识无效，应形如 web:v_ABCD2345、tg:123 或 tg-group:-100123。'
      const result = await service.rebuildVisitorJournal(story.id, key)
      if (!result) return '访客标识无效。'
      return result.count ? `已重建 ${result.key} 的 journal，共 ${result.count} 条消息。` : `${result.key} 没有消息记录，已删除其 journal 文件。`
    })

  ctx.command('interlude.memory.consolidate', '管理员：立即执行一次每晚记忆整理（合并重复事实、矛盾检查、删除过期访客记录）；执行前会询问 y/n')
    .action(async ({ session = missingSession() }) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      const ttl = service.config.memory?.visitorTtlDays ?? 0
      const expiry = ttl > 0 ? `超过 ${ttl} 天的访客记录会被替换为占位符，无法恢复` : '访客记录不会过期（visitorTtlDays=0）'
      if (!await askConfirmation(session, `即将整理长期事实：合并重复、让被新事实推翻的旧事实失效；${expiry}。确认执行吗？(y/n)`)) return '操作已取消。'
      const result = await service.consolidateStory(story)
      return `记忆整理完成：合并重复事实 ${result.merged} 条，矛盾失效 ${result.contradicted} 条，过期访客记录 ${result.expired} 条。`
    })

  ctx.command('interlude.memory.intents [limit:number]', '管理员：查看等待中的计划、提醒、承诺与剧情余波')
    .action(async ({ session = missingSession() }, limit = 20) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      const intents = await service.adminPendingIntents(story.id, limit)
      if (!intents.length) return '当前没有等待中的计划、提醒、承诺或剧情余波。'
      return intents.map(intent => {
        const active = intent.type === 'active-consequence' && intent.payload?.lifecycle === 'active'
        const timing = active
          ? `持续影响至=${String(intent.payload?.expiresAt || '未设置')}`
          : `最早执行=${intent.notBefore.toISOString()}`
        return `#${intent.id} [${intent.type}] 参与者=${intent.participantId || '全局'} ${timing}\n${intent.summary}`
      }).join('\n\n')
    })

  ctx.command('interlude.memory.cancel <id:number>', '管理员：取消指定的等待中意图或延迟消息')
    .action(async ({ session = missingSession() }, id) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      return await service.cancelAdminIntent(story.id, id) ? `意图 #${id} 已取消。` : `未找到等待中的意图 #${id}。`
    })

  ctx.command('interlude.memory.patches [limit:number]', '管理员：查看人物、关系和世界设定的演化提案')
    .action(async ({ session = missingSession() }, limit = 20) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      const patches = await service.adminStatePatches(story.id, limit)
      if (!patches.length) return '当前没有设定演化提案。'
      return patches.map(patch => `#${patch.id} [${patch.status}/${patch.target}/${patch.impact}] 置信度=${patch.confidence.toFixed(2)}\n提案：${patch.proposedValue}\n证据：${patch.evidence}`).join('\n\n')
    })

  ctx.command('interlude.memory.reject <id:number>', '管理员：拒绝一条尚未应用的设定演化提案')
    .action(async ({ session = missingSession() }, id) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      return await service.rejectAdminStatePatch(story.id, id) ? `设定演化提案 #${id} 已拒绝。` : `未找到待审核的设定演化提案 #${id}。`
    })

  ctx.command('interlude.overlay.clear <target:string>', '管理员：只清理指定部分的设定演化 overlay，不删除剧本和记忆；执行前会询问 y/n')
    .action(async ({ session = missingSession() }, target) => {
      if (!requireManager(service, session)) return '无权限：当前账号不是主人。'
      const normalized = String(target || '').trim().toLowerCase() as 'character' | 'perspective' | 'relationship' | 'world' | 'all'
      if (!['character', 'perspective', 'relationship', 'world', 'all'].includes(normalized)) return 'target 必须是 character、perspective、relationship、world 或 all。'
      if (!await askConfirmation(session, `即将清理 ${normalized} overlay；剧本和记忆不会删除。确认执行吗？(y/n)`)) return '操作已取消。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      const result = await service.clearSettingOverlay(story, normalized)
      const participantNote = normalized === 'relationship' || normalized === 'all' ? `，已清理 ${result.participantCount} 个参与者关系 overlay` : ''
      return `已清理 ${normalized} overlay${participantNote}；剧本、长期事实和普通记忆均未删除。`
    })

  ctx.command('interlude.overlay.status', '管理员：查看当前 overlay、待积累提案和压缩归档状态')
    .action(async ({ session = missingSession() }) => {
      if (!requireManager(service, session)) return '无权限：当前账号不是主人。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      const status = await service.adminOverlayStatus(story.id)
      const overlay = JSON.stringify(status.state)
      return [
        `当前全局 overlay：${overlay === '{}' ? '空' : overlay}`,
        `待积累提案：${status.proposed.length} 条（需要跨多个剧本回合和日期后才会应用）`,
        `已应用/已归档提案：${status.applied.length} 条`,
        `已清理提案：${status.cleared.length} 条`,
        `overlay 压缩快照：${status.snapshots.length} 条`,
        `参与者关系 overlay：${status.participantOverlays.length} 个`,
      ].join('\n')
    })

  ctx.command('interlude.overlay.compact', '管理员：只合并和压缩已应用的 overlay，不整理普通剧本记忆')
    .action(async ({ session = missingSession() }) => {
      if (!requireManager(service, session)) return '无权限：当前账号不是主人。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      const changed = await service.compactOverlay(story)
      return changed ? 'overlay 合并和压缩完成。' : '没有需要合并或压缩的 overlay。'
    })

  ctx.command('interlude.database.clear', '管理员：清空本地叙事数据库；执行前会询问 y/n')
    .action(async ({ session = missingSession() }) => {
      if (!requireManager(service, session)) return '无权限：当前账号不是主人。'
      if (!await askConfirmation(session, '即将清空 Interlude 数据库，剧本、记忆和状态记录都会删除。确认执行吗？(y/n)')) return '操作已取消。'
      const result = await service.clearDatabase()
      return `Interlude 数据库清空完成：处理 ${result.removed} 条记录${result.logicallyCleared ? `，其中 ${result.logicallyCleared} 条因 SQLite 锁定改为逻辑清空` : ''}。`
    })

  ctx.command('interlude.purge.all', '管理员：彻底重置剧本、记忆与 Canon；执行前会询问 y/n')
    .action(async ({ session = missingSession() }) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      if (!await askConfirmation(session, '即将删除剧本、记忆、事实、意图和状态。确认执行吗？(y/n)')) return '操作已取消。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      await service.purgeAllData(story.id)
      return '已彻底重置：旧剧本、场景摘要、剧情弧线、长期事实、记忆、意图、状态演化和参与者关系状态均已清除；当前故事保留为空白的全局主剧本，Canon 已按当前 config.yaml 配置重建。'
    })

  // text 参数读取剩余全文；两个时间参数分别使用 string。
  ctx.command('interlude.purge.range <from:string> <to:string>', '管理员：删除时间范围内的剧本和关联记忆；时间使用 ISO-8601；执行前会询问 y/n')
    .action(async ({ session = missingSession() }, fromText, toText) => {
      if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
      const from = new Date(String(fromText ?? '').trim())
      const to = new Date(String(toText ?? '').trim())
      if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from > to) return '时间范围无效，请使用 ISO-8601，例如 2026-08-01T00:00:00+08:00。'
      if (!await askConfirmation(session, `即将删除 ${from.toISOString()} 至 ${to.toISOString()} 范围内的剧本和关联记忆。确认执行吗？(y/n)`)) return '操作已取消。'
      const story = await requireStory(service, session)
      if (typeof story === 'string') return story
      await service.purgeStoryRange(story.id, from, to)
      return `已删除 ${from.toISOString()} 至 ${to.toISOString()} 范围内的剧本和关联记忆；Canon 与参与者身份未删除。`
    })
}

/** Telegram menu: owner-only commands, short descriptions (menu shows one line). */
export function commandMenu(ctx: Runtime) {
  return ctx.commandList().filter(command => command.menuName).map(command => ({
    command: command.menuName!,
    description: shortDescription(command.description).slice(0, 256),
  }))
}

const CATEGORY_LABEL: Record<CallCategory, string> = {
  'owner-chat': '主人私聊', 'visitor-chat': '访客与群聊', background: '后台推进', memory: '记忆整理', 'public-aux': '公开辅助',
}

/** /route spend: the real bill so far this billing period (roadmap 12.6); later requests add on top. */
function routeSpend(service: InterludeService, amount?: string, providerId?: string) {
  const usd = Number(amount)
  if (!amount || !Number.isFinite(usd) || usd < 0) return undefined
  const providers = [...new Set(Object.values(service.llm.routing.models).map(spec => spec.provider))].filter(provider => provider.budget)
  const provider = providerId ? providers.find(item => item.id === providerId) : providers.length === 1 ? providers[0] : undefined
  if (!provider) return providers.length ? `请指定 provider：${providers.map(item => item.id).join('、')}。` : '没有设置了 budget 的模型服务。'
  service.llm.governor.setBaseline(provider, usd)
  return `已记下 ${provider.id} 本账期截至此刻的实际花费 $${usd.toFixed(2)}，之后只叠加新的请求。`
}

/** /route pin: testing only, in memory; the model must be able to receive the category's data (S18). */
function routePin(service: InterludeService, category?: string, modelId?: string) {
  if (!category || !modelId) return undefined
  if (service.llm.routing.legacy) return '未写 llm 段时只有一个模型，不能固定。'
  if (!(CALL_CATEGORIES as string[]).includes(category)) return `类别只能是 ${CALL_CATEGORIES.join('、')}。`
  try {
    service.llm.governor.pin(category as CallCategory, modelId === 'auto' ? undefined : modelId)
  } catch (error) { return (error as Error).message }
  return modelId === 'auto' ? `${category} 已恢复按候选链选择。` : `${category} 已临时固定到 ${modelId}（只在内存，重启失效；每次调用仍检查数据级别）。`
}

/** /doctor lines for daily turns, approvals and recent warnings (roadmap 阶段 6). */
async function healthSummary(service: InterludeService) {
  const health = await service.healthStats()
  const { used, limit } = health.quota
  const time = (date: Date) => date.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
  const lines = [
    `今日非主人轮数：已用 ${used} / ${limit}，剩余 ${Math.max(0, limit - used)}。`,
    `待审批命令：${health.pendingApprovals} 条。`,
  ]
  if (health.blind) lines.push('最近错误：失明模式下不记录。')
  else if (!health.errors.length) lines.push('最近错误：24 小时内没有（只算本次启动以来）。')
  else {
    lines.push(`最近错误：24 小时内 ${health.errorCount >= 20 ? '20 条以上' : `${health.errorCount} 条`}，最新 ${health.errors.length} 条：`)
    for (const item of health.errors) lines.push(`  ${time(item.at)} ${item.level === 'error' ? '错误' : '警告'} ${item.message}`)
  }
  return lines.join('\n')
}

/** One line for /doctor (roadmap 12.9). */
export async function routeSummary(service: InterludeService) {
  const routing = service.llm.routing
  if (routing.legacy) return `模型路由：LLM_* 单模型（${service.mainModelLabel()}）。`
  const out = Object.values(routing.models).map(spec => ({ spec, state: service.llm.governor.state(spec) }))
    .filter(item => item.state.disabled || item.state.cooldown)
  const chat = await service.llm.availability('visitor-chat', 'session')
  return `模型路由：${Object.keys(routing.models).length} 个模型；${out.length ? `停用或冷却中：${out.map(item => item.spec.id).join('、')}` : '全部可用'}；访客对话${chat.ok ? '可用' : '目前没有可用模型'}。/route 查看详情。`
}

/** /route: the parsed routing, today's and this month's booked usage, last probe and error per model. */
async function routeReport(service: InterludeService) {
  const routing = service.llm.routing
  const time = (date: Date) => date.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
  const usd = (value: number) => `$${value.toFixed(value && value < 0.01 ? 4 : 2)}`
  const pick = (tag: CallTag) => {
    try { return service.llm.select(tag, { system: [], messages: [], temperature: 0, maxTokens: 1, timeout: 1 }).id } catch { return '无可用模型' }
  }
  // Before any pick: selecting checks budgets, which need this month's spend loaded.
  await service.llm.governor.refresh()
  const lines = [routing.source === 'llm'
    ? '模型路由：llm 段（按候选链依次尝试；冷却、免费额度、预算与平摊线由宿主检查）'
    : '模型路由：LLM_* 单模型（未写 llm 段）']
  if (routing.legacy) {
    const tasks = { narrative: '主叙事', compaction: '记忆压缩', alter: 'Alter 分析', name: '姓名审查' } as const
    for (const [task, label] of Object.entries(tasks)) lines.push(`  ${label} → ${routing.legacy[task as keyof typeof tasks]}`)
  } else {
    const rows: Array<[CallCategory, DataLevel]> = [['owner-chat', 'private'], ['visitor-chat', 'session'], ['background', 'private'],
      ['memory', 'private'], ['public-aux', 'public'], ['public-aux', 'session']]
    for (const [category, level] of rows) {
      const pinned = service.llm.governor.pins.get(category)
      lines.push(`  ${CATEGORY_LABEL[category]}（${category}，${level}）→ ${pick({ category, dataLevel: level, task: 'narrative' })}${pinned ? `（已固定 ${pinned}）` : ''}`)
    }
    const providers = [...new Set(Object.values(routing.models).map(spec => spec.provider))].filter(provider => provider.budget)
    if (providers.length) lines.push('', '预算：')
    for (const provider of providers) {
      const status = service.llm.governor.budgetStatus(provider)!
      lines.push(`• ${provider.id}：本月已结算 ${usd(status.settled)} + 在途 ${usd(status.inflight)}；平摊线 ${usd(status.pace)}，上限 ${usd(status.cap)}${status.dailyUsd !== undefined ? `；今日 ${usd(status.today)} / ${usd(status.dailyUsd)}` : ''}`)
    }
  }
  lines.push('', '模型：')
  for (const row of await service.llm.usageSummary()) {
    const { spec } = row
    lines.push(`• ${spec.id}：${spec.provider.id} / ${spec.model}，思考 ${spec.thinking}，可收 ${spec.provider.dataPolicy}`)
    lines.push(`  今日 ${row.todayRequests} 次${spec.dailyRequests !== undefined ? `（免费额度已占 ${service.llm.governor.freeUsed(spec)} / ${spec.dailyRequests}）` : ''}，${usd(row.todayUsd)}；本月 ${usd(row.monthUsd)}${spec.prices.length ? '' : '（无价格表，不计费用）'}`)
    const state = service.llm.governor.state(spec)
    if (state.disabled) lines.push(`  ⛔ 已停用：${state.disabled}（/route probe 通过后恢复）`)
    if (state.cooldown) lines.push(`  ⏸ 冷却到 ${time(new Date(state.cooldown.until))}：${state.cooldown.reason}`)
    if (row.probe) lines.push(`  probe：${row.probe.ok ? '正常' : `${row.probe.configError ? '配置或密钥有误，' : ''}${row.probe.detail}`}（${time(row.probe.at)}）`)
    if (row.lastError) lines.push(`  最近错误：${row.lastError.message}（${time(row.lastError.at)}）`)
  }
  return lines.join('\n')
}

function feedLines(service: InterludeService) {
  const sources = service.feeds.enabled()
  if (!sources.length) return ['自动导入：未开启。']
  return ['自动导入：', ...sources.map(source => {
    const status = service.feeds.status(source)
    if (!status) return `• ${source}：还没有抓取过`
    const result = status.ok ? status.empty ? '成功，近 30 天没有内容' : '成功' : `失败（${status.error ?? '未知'}），保留旧文件`
    return `• ${source}：${result}，${new Date(status.at).toLocaleString('zh-CN', { hour12: false })}`
  })]
}

async function interviewLines(service: InterludeService) {
  const lines: string[] = []
  const open = service.currentInterview()
  if (open) lines.push(`采访：等你回答「${open.question}」`)
  const pending = await service.kbCandidates.pending()
  if (pending.length) lines.push(`待确认候选 ${pending.length} 条：${pending.map(row => `#${row.id} ${row.heading}`).join('，')}`)
  const gaps = service.gaps.top(5, new Date(), 30)
  if (gaps.length) lines.push('访客知识缺口：', ...gaps.map(gap => `• ${gap.topic}（${gap.count} 位访客）`))
  return lines
}

async function knowledgeReport(service: InterludeService, status: Awaited<ReturnType<InterludeService['knowledge']['status']>>) {
  const extra = [...feedLines(service), ...await interviewLines(service)]
  if (!status.exists) return [`知识库目录不存在：${status.dir}\n建好目录并写 about.md 即可；不存在时访客回合使用 memory.publicOwnerProfile。`, ...status.warnings.map(warning => `⚠️ ${warning}`), ...extra].join('\n')
  const lines = [`知识库目录：${status.dir}`, `about.md：${status.about ? '有' : '没有'}`]
  const whole = status.files.filter(file => file.whole), searched = status.files.filter(file => !file.whole)
  const size = (files: typeof whole) => (files.reduce((sum, file) => sum + file.bytes, 0) / 1024).toFixed(1)
  lines.push(whole.length ? `每轮全文带上 ${whole.length} 个文件，共 ${size(whole)} KB：` : '没有自己写的文件，改用 memory.publicOwnerProfile。')
  for (const file of whole) lines.push(`• ${file.path}：${file.title}`)
  if (searched.length) lines.push(`按话题检索 ${searched.length} 个文件（feeds/、interview/），共 ${size(searched)} KB：`)
  for (const file of searched) lines.push(`• ${file.path}：${file.sections} 块${file.updated ? `，更新于 ${file.updated}` : ''}`)
  if (status.warnings.length) lines.push('警告：', ...status.warnings.map(warning => `⚠️ ${warning}`))
  return [...lines, ...extra].join('\n')
}

function shortDescription(description: string) {
  return description.replace(/^(?:管理员|高级)：/, '').split('；')[0]
}

interface CommandDoc { detail?: string; example?: string; confirm?: boolean }

const HELP_SECTIONS: Array<{ title: string; commands: Record<string, CommandDoc> }> = [
  { title: '🧭 基础', commands: {
    'interlude.start': { detail: '能收到回复就说明 Bot 在线、长轮询正常。' },
    'interlude.help': { example: '/help memory_facts' },
    'interlude.doctor': { detail: '列出阻断项和提示，启动故事前先跑一次。' },
    'interlude.story.start': { detail: '只在 runtime.autoCreate 关闭时需要。', confirm: true },
    'interlude.status': {},
    'interlude.pause': { detail: '暂停后不再自动推进和主动联系；私聊消息照常记录。' },
    'interlude.resume': {},
    'interlude.advance': { detail: '立即执行一次后台推进，期间产生的可见消息会发出。' },
  } },
  { title: '🔌 功能开关', commands: {
    'interlude.tools': { detail: '状态存在数据库中，重启后保持。默认关闭。', example: '/tools on' },
    'interlude.web': { detail: '立即开关端口，重启后保持。默认关闭。', example: '/web on' },
    'interlude.route': { detail: '不写 llm 段时只有一个模型。probe 给每个模型发一个极小请求，通过后解除该模型（及其服务）的停用。spend 把实际账单记为本账期基线（只有一个带预算的服务时可省略 provider）。pin 只在内存，重启失效，仍检查数据级别。', example: '/route spend 1.25 gemini-paid' },
    'interlude.kb': { detail: '只读目录内的 .md 普通文件；about.md 每轮都给 Alice，其他文件按 ## 切块、按话题检索。' },
    'interlude.kb.reload': { detail: '改了文件会自动生效，一般不需要。' },
    'interlude.kb.feeds': { detail: '平时每天自动抓一次；失败只记日志，保留上一版文件。' },
    'interlude.kb.interview': { detail: 'Alice 会在私聊里问你一个问题；你的下一条回复会被整理成草稿，再由你点按钮决定写不写入知识库。' },
    'interlude.kb.gaps.clear': { detail: '缺口是访客问到、知识库里没有的话题，只记主题和人数。' },
    'interlude.quota': { detail: '每条访客消息、其他私聊消息、每次群聊发言各算一轮，按故事时区每天零点重置。默认 200，修改后立即生效并保持。', example: '/quota 300' },
  } },
  { title: '🔍 查看', commands: {
    'interlude.timeline': { detail: 'limit 最多 30。', example: '/timeline 20' },
    'interlude.memory': { detail: 'limit 最多 30。', example: '/memory 5' },
    'interlude.context': {},
    'interlude.context.public': { detail: '用来确认访客回合看不到私密内容。' },
    'interlude.script': { detail: '条目前的 e 编号可用于 forget、public、private。limit 最多 50。', example: '/script 30' },
    'interlude.exec': { example: '/exec 12' },
  } },
  { title: '🧠 记忆', commands: {
    'interlude.memory.facts': { detail: '条目前的 f 编号可用于 forget、public、private。', example: '/memory_facts 30' },
    'interlude.memory.search': { example: '/memory_search 樱花' },
    'interlude.memory.add': { example: '/memory_add promise 周末一起去看海' },
    'interlude.memory.forget': { detail: '编号写 f12 或 e34；纯数字视为事实。删除剧本条目时会确认。', example: '/memory_forget f12' },
    'interlude.memory.public': { detail: '公开后，访客和频道回合也能读到。', example: '/memory_public f12' },
    'interlude.memory.private': { example: '/memory_private e34' },
    'interlude.memory.visitors': {},
    'interlude.memory.visitor': { example: '/memory_visitor tg:123456' },
    'interlude.visitor.forget': { detail: '网站访客写 web:v_ 码或 web:g_ 码，该身份码随之作废。数据库备份里的副本不会删除，14 天内轮换掉。', example: '/visitor_forget web:v_ABCD2345', confirm: true },
    'interlude.journal.rebuild': { detail: '只重建访客文件；剧情概要不可重建。', example: '/journal_rebuild web:v_ABCD2345' },
    'interlude.memory.consolidate': { confirm: true },
    'interlude.compact': {},
  } },
  { title: '📅 计划与设定演化', commands: {
    'interlude.memory.intents': { detail: '编号可用于 memory_cancel。' },
    'interlude.memory.cancel': { example: '/memory_cancel 8' },
    'interlude.memory.patches': { detail: '编号可用于 memory_reject。' },
    'interlude.memory.reject': { example: '/memory_reject 3' },
    'interlude.overlay.status': {},
    'interlude.overlay.compact': {},
    'interlude.overlay.clear': { detail: 'target 取 character、perspective、relationship、world、all。', example: '/overlay_clear relationship', confirm: true },
  } },
  { title: '⚠️ 高级与危险操作', commands: {
    'interlude.setup': { detail: '参数是一个 JSON 对象，只覆盖给出的字段。', example: '/setup {"perspective":"……"}' },
    'interlude.script.note': { detail: 'Alice 会按注记行事，但不会提起注记本身。', example: '/script_note 她上周已经搬到了海边' },
    'interlude.purge.range': { detail: '时间使用 ISO-8601，带时区。', example: '/purge_range 2026-08-01T00:00:00+08:00 2026-08-02T00:00:00+08:00', confirm: true },
    'interlude.purge.all': { detail: '保留空白主剧本，按当前 config.yaml 重建 Canon。', confirm: true },
    'interlude.database.clear': { detail: '清空全部叙事数据，无法恢复。', confirm: true },
  } },
]

function helpReply(ctx: Runtime, name?: string): HtmlReply | string {
  const commands = new Map(ctx.commandList().map(command => [command.name, command]))
  const docs = new Map(HELP_SECTIONS.flatMap(section => Object.entries(section.commands)))
  const render = (key: string) => {
    const command = commands.get(key)
    if (!command) return ''
    const doc = docs.get(key) ?? {}
    const args = command.spec.split(' ').slice(1).map(arg => arg.replace(/:[a-z]+/, '')).join(' ')
    return [
      `<b>/${command.menuName}</b>${args ? ` <code>${escapeHtml(args)}</code>` : ''}${doc.confirm ? ' 🔐' : ''}`,
      escapeHtml(command.description.replace(/^(?:管理员|高级)：/, '')),
      ...(doc.detail ? [`<i>${escapeHtml(doc.detail)}</i>`] : []),
      ...(doc.example ? [`例：<code>${escapeHtml(doc.example)}</code>`] : []),
    ].join('\n')
  }
  if (name?.trim()) {
    const raw = name.trim().replace(/^\//, '').replace(/@\S+$/, '').toLowerCase()
    const key = commands.has(raw) ? raw : ctx.commandList().find(command => command.menuName === raw || command.name === `interlude.${raw}`)?.name
    if (!key) return `没有命令 ${raw}。发送 /help 查看全部命令。`
    return { html: `${render(key)}\n\n<i>也可以写成 /${key}</i>` }
  }
  const intro = [
    '<b>📖 Alice 管理命令</b>',
    '',
    '这些命令只在主人私聊中有效，其他聊天发送会被忽略。',
    '• <code>&lt;参数&gt;</code> 必填，<code>[参数]</code> 可选，发送时不带括号',
    '• 🔐 表示执行前会询问，60 秒内回复 <code>y</code> 或 <code>n</code>',
    '• 旧写法 <code>/interlude.memory.facts</code> 与 <code>/memory_facts</code> 等价',
    '• <code>/help 命令名</code> 只看一条命令',
  ].join('\n')
  const listed = new Set(docs.keys())
  const others = [...commands.keys()].filter(key => !listed.has(key))
  const sections = [
    ...HELP_SECTIONS.map(section => ({ title: section.title, keys: Object.keys(section.commands) })),
    ...(others.length ? [{ title: '其他', keys: others }] : []),
  ]
  // Pack sections into as few messages as fit; a section never spans two messages.
  const messages = [intro]
  for (const section of sections) {
    const block = [`<b>${section.title}</b>`, '', section.keys.map(render).filter(Boolean).join('\n\n')].join('\n')
    const joined = `${messages.at(-1)}\n\n\n${block}`
    if (joined.length <= 4000) messages[messages.length - 1] = joined
    else messages.push(block)
  }
  return { html: messages }
}

function escapeHtml(text: string) {
  return String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function formatDuration(seconds: number) {
  const minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24)
  if (days) return `${days} 天 ${hours % 24} 小时`
  if (hours) return `${hours} 小时 ${minutes % 60} 分钟`
  return minutes ? `${minutes} 分钟` : `${Math.floor(seconds)} 秒`
}

async function askConfirmation(session: Session, message: string) {
  await session.send(`${message}\n请在 60 秒内回复 y 或 n。`)
  const answer = await session.prompt(60_000)
  return /^(?:y|yes)$/i.test(String(answer ?? '').trim())
}

function formatStoryStartReadiness(readiness: import('./service').StoryStartReadiness, title = 'config.yaml 档案检查') {
  const preview = readiness.preview
  return [
    title,
    `主角：${preview.characterName || '未填写'}`,
    `角色设定：${preview.characterProfile ? '已填写' : '未填写'}`,
    `Perspective：${preview.perspective ? '已填写' : '未填写'}`,
    `世界：${preview.world ? '已填写' : '未填写'}`,
    `时区：${preview.timezone}`,
    `主模型：${preview.model}`,
    `自动创建：${preview.autoCreate ? '开启' : '关闭'}`,
    ...(readiness.existing ? [`运行中故事：${readiness.existing.setting.character.name}（${readiness.existing.status}）`] : ['运行中故事：尚未创建']),
    ...readiness.blockers.map(item => `阻断：${item}`),
    ...readiness.warnings.map(item => `提示：${item}`),
    readiness.existing
      ? '结果：已有运行中故事，无需再次启动。'
      : readiness.ready ? '结果：可以启动。' : '结果：请先完成阻断项。',
  ].join('\n')
}

async function requireStory(service: InterludeService, session: Session) {
  if (!service.canHandleSession(session)) return '当前 Telegram 聊天未获授权。请检查环境变量 TELEGRAM_CHAT_IDS。'
  return await service.findStory(session) ?? '当前私聊还没有故事。请先在 config.yaml 完成档案，然后执行 /doctor；手动启动请使用 /story_start，或开启 runtime.autoCreate 后直接发送第一条私聊。'
}

async function changeStatus(service: InterludeService, session: Session, status: 'active' | 'paused') {
  if (!requireManager(service, session)) return '当前 Telegram 聊天没有管理权限。'
  const story = await requireStory(service, session)
  if (typeof story === 'string') return story
  await service.setStatus(story, status)
  return status === 'active' ? '故事已恢复自动处理。' : '故事已暂停自动处理；已有记录不会删除。'
}

/** undefined: just show the state; null: not a recognised value. */
function parseSwitch(text: unknown): boolean | undefined | null {
  const value = String(text ?? '').trim().toLowerCase()
  if (!value) return undefined
  if (['on', 'open', 'true', '1', '开', '开启'].includes(value)) return true
  if (['off', 'close', 'false', '0', '关', '关闭'].includes(value)) return false
  return null
}

function requireManager(service: InterludeService, session: Session) { return service.canManageSession(session) }

const MEMORY_REF_HELP = '编号格式：f12（事实，纯数字或 #12 也算事实）、e34（剧本条目）。'
const MEMORY_REF_KINDS = { f: 'fact', e: 'entry' } as const

function parseMemoryRef(text: unknown): MemoryRef | undefined {
  const match = /^(?:#|([fe]))?(\d{1,15})$/i.exec(String(text ?? '').trim())
  if (!match) return undefined
  const kind = MEMORY_REF_KINDS[(match[1]?.toLowerCase() ?? 'f') as keyof typeof MEMORY_REF_KINDS]
  return { kind, id: Number(match[2]) }
}

function formatMemoryRef(ref: MemoryRef) {
  return `${({ fact: '事实', entry: '剧本条目' })[ref.kind]} ${ref.kind[0]}${ref.id}`
}

/** 🔒 private, 🌐 public, 👤<key> one visitor (roadmap §4.9). */
function audienceMark(value: unknown) {
  const audience = normalizeAudience(value)
  return audience === 'public' ? '🌐' : audience === 'private' ? '🔒' : `👤${audience.slice('visitor:'.length)}`
}

function clip(text: string, max: number) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

function isFactScope(value: string): value is 'character' | 'world' | 'relationship' | 'event' | 'promise' {
  return ['character', 'world', 'relationship', 'event', 'promise'].includes(value)
}

