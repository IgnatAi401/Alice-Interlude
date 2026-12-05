# 当前改造记录

## 未发布

- 知识库改为手写文件每轮全文带上：`knowledge.dir` 里你自己写的 `.md`（`feeds/`、`interview/` 以外）不再按话题检索，每个聊天回合都全文交给 Alice，放在请求开头供模型服务缓存，没有字数上限；只有自动导入和采访回答仍按话题检索，`knowledge.topK`、`knowledge.maxChars` 只管这部分。`/kb` 分开列出两类文件。修复 `/kb_reload` 回复显示为 `[object Promise]`。
- 审查修复：模型输出不能再创建宿主内部的计划类型（如补发、采访）；公开记录被撤回时，访客看到的“Alice 此刻在做什么”一并清除；重启后先发 `/route` 不再让本月预算从 0 算起；网站排队上限在消息进入时就占位，同一时刻涌入的新访客不会超过 `web.maxQueuedTurns`，访客的到期计划在满员时等下次扫描；采访只在问题确实发出后才等回答，草稿失败会自动重试（最多 3 次）；日志中的访客模式码只显示前 6 位；自动导入拒绝本机与内网地址；请求导出写入失败不再卡住预算。
- 运维：`/doctor` 增加今日非主人轮数余量、待审批命令数和最近的警告与错误（只在内存，重启清空；失明模式下不记录）。新增私聊提醒：非主人轮数用到 90% 和用完时各提醒一次（每天），模型请求连续失败 3 次时提醒（每小时最多一次）。
- 知识库自动导入与采访：`knowledge.feeds` 可开启 GitHub、RSS、Bangumi、Steam 四个公开来源，每天导入到 `feeds/`；`knowledge.interview`（默认每天 1 个问题，0 关闭）让 Alice 在私聊里问你问题，回答整理成草稿后由你点按钮决定写入 `interview/`、只私下记住或删除；访客问到知识库里没有的话题会记成“知识缺口”（只有主题和人数），用于选题，你私聊时 Alice 也能看到。新增 `/kb_feeds`、`/kb_interview`、`/kb_gaps_clear`，`/kb` 显示导入结果、候选与缺口；新环境变量 `STEAM_API_KEY`（仅 Steam 导入需要）。
- 访客并行：不同访客（网站、其他私聊、群聊）的回复可以同时生成，默认最多 3 个（`web.maxConcurrentTurns`），其余按访客轮流排队，最多 20 个（`web.maxQueuedTurns`）；排满时网站返回 429 `code: "busy"` 和一句“稍等”，不计入每日轮数。主人私聊和后台推进不再等访客。网站的 typing 在排队和生成期间持续显示，回合结束时停止。访客的延迟回复也在自己的名额里处理，不再占用后台推进。
- 多模型路由（`llm` 段）的分流、额度与预算生效：`when: surplus/ample`、`budget`（月硬上限、每日上限、按天平摊）、`dailyRequests`、`turn.maxRequests` 开始起作用；429、5xx、400、401 等按范围冷却或停用（`/route probe` 通过后恢复）；输出不是合法 JSON 时每回合换一次候选；一个回合有统一的截止时间和请求次数上限。新增 `/route spend`（按账单校准）、`/route pin`（临时固定模型），`/route` 显示冷却、额度和预算，`/doctor` 增加一行路由摘要；key 失效、碰到消费上限、对话模型全部不可用时私聊提醒你。所有候选不可用时网站返回 429 `code: "model_unavailable"`。网站说明页告知补充“对话会交给第三方 AI 模型服务处理”。不写 `llm` 段时行为不变。
- 访客回合不再改动 Alice 的主时间线（网站、其他私聊、群聊）：不推进故事游标、不改自动推进计划、不更新 Alter 与生活节奏，各自从自己上次对话处接着写；只能完成自己的到期计划，不再顺手完成全局计划；事实数满额时只淘汰同一访客自己的事实，主人的事实不受影响；访客对话不再进入主线场景摘要。清空故事或删除访客时，进行中的旧回复直接丢弃。`/visitor_forget` 同时作废该网站身份并断开其连接；访客模式过期或身份被清理时也会断开连接。
- 后台推进后另写一句“Alice 此刻在做什么”的公开状态（只用公开内容，单独一次调用），访客聊天时会参考它。后台自动推进默认间隔从 40 分钟改为 90 分钟（随机浮动 10 分钟），已在配置里写了间隔的保持原值。

- 新增主人知识库（`knowledge.dir`，默认 `~/AliceWorkspace/profile`）：`about.md` 每轮注入，其他 Markdown 文件按 `##` 切块、按聊天话题检索，以 `<owner_profile>` 交给网站、其他私聊、群聊和主人私聊的回合；非主人聊天里 Alice 只据此谈论主人，没写的说不知道。改文件即时生效。新增 `/kb`、`/kb_reload`。`memory.publicOwnerProfile` 改为没有 `about.md` 时的兜底，以后删除。
- 模型调用改经适配层 `src/llm/`（Anthropic Messages 与 Gemini 原生协议）。不写新的 `llm` 段时行为不变，仍用 `LLM_*` 单模型。新增 `/route` 查看路由与今日、本月用量费用，`/route probe` 给每个模型发一个极小请求做检查；每次模型请求记入 `interlude_model_usage` 表（只有用量和费用，不含内容和 key，保留 90 天）。`/route probe` 只报告结果，不会让路由跳过出错的模型。写了 `llm` 段时不再校验用不到的 `LLM_MODEL`、`LLM_BASE_URL`。`llm` 段目前只供试用：每类调用按顺序试可用候选，网络错误、超时、429、5xx、key 或参数被拒时立即换下一个；还有后备时单次请求最多等 `llm.turn.attemptSeconds`（默认 25 秒），整次不超过 `llm.turn.deadlineSeconds`（访客 60、主人 90 秒）；刚失败的模型 5 分钟内（429 为 1 分钟）排到最后。带 `when` 的候选和预算控制要到阶段 12b。模型请求不再跟随重定向。
- 访客记录默认长期保存：`memory.visitorTtlDays` 默认从 30 改为 0（已在配置里写了天数的保持原值）；网站说明页告知改为“对话会被保存，站长（主人）可以查看”（不写保留天数）。新增 `/visitor_forget <标识>` 删除单个访客的记录、网页聊天记录和 journal 文件。
- 新增人可读档案 `data/journal/`（`journal.enabled` 默认开启，`journal.dir`）：每个访客一个 Markdown 文件逐条记录对话，`INDEX.md` 列出访客，`story/<年-月>.md` 追加场景摘要、剧情弧和每日状态；`/journal_rebuild <标识>` 重建访客文件，清空故事时整体归档到 `archive/`。`/doctor` 增加数据库大小与访客数。
- 数据库每日自动备份到 `data/backups/`，保留最近 14 份；恢复步骤见 `docs/guide/DEPLOYMENT.md` 第 4 节。
- 网站接口防刷身份：申请身份码改为单独限额（新配置 `web.newVisitorsPerIpPerHour` 默认 5、`web.newVisitorsPerIpPerDay` 默认 10、全站 `web.newVisitorsPerHour` 默认 30，超出分别返回 429 `code: "visitor_limit"` / `"visitor_busy"`），不再占用消息的 IP 限额；新增每个 IP 每天的消息上限 `web.turnsPerIpPerDay`（默认 40，超出返回 429 `code: "ip_daily_limit"`），一个人换多少身份都用不光全站每日轮数；所有按 IP 的限制对 IPv6 按 /64 前缀计。
- 主人私聊时，Alice 能看到最近几位访客（其他私聊、群聊、网站）的最后几句对话，包在 `<visitor_notes>` 里作为引用资料；新增 `memory.visitorDigestLimit`（默认 5 位，0 关闭）、`memory.visitorDigestDays`（默认 3 天）。带了访客资料的回合写出的事实一律为私密；后台推进不再读取访客记录。
- 部署调整：`api.ignat.ai` 上给人看的页面（`/`、`/alice/` 和其余路径的 404）改由独立的文档站（`API-Page` 项目，Cloudflare Worker 路由）提供；Tunnel 的 ingress 只转发 `/alice/api/*`，并需在 Cloudflare 为 `api.ignat.ai/alice/api/*` 建一条不运行 Worker 的路由。程序行为不变，Alice 内置说明页只在本机可见。步骤见 `docs/guide/DEPLOYMENT.md` 第 5 节。
- 配置文件改为 YAML：程序读取 `config.yaml`（不再读取 `config.json`，旧部署需按新模板改写），模板为 `config.example.yaml`。模板与 `.env.example` 列出全部可配置项，可选项以 `#` 注释给出默认值。
- 网站接口去掉旧数据兼容：所有 `v_` 码都有姓名，`/api/history` 一定返回 `name`，每次成功改名都计次；`/api/history` 的密码只认 `X-Visitor-Key` 请求头（只有 `/api/events` 接受查询参数）；身份发出第一条消息即标记为已聊天，清理时不再回查聊天记录。配置里残留 `tools.enabled`、`web.enabled`、`sharedStory.managerAccounts` 时改为通用的“不支持的配置项”报错。
- 网站姓名政治筛查：政治昵称只拦明确内容：政治人物全名、党政军机构或官方身份、明确政治事件、分裂主张、政治组织和口号；简繁体与明确外文全名同样检查。包子、维尼、64 等隐喻、暗语、谐音、拆字和缩写不做政治推断；普通姓名、地名和一般词不因联想拒绝。政治拒绝沿用 422 `name_rejected`，原因统一为“姓名包含明确政治内容，请换个称呼”。
- 网站访客姓名：`POST /api/visitor` 申请 `v_` 码必须带 `name`（1–24 字），姓名与码绑定，作为发送者名字交给模型；访客模式（`g_` 码）不能取名，固定叫“访客”+ 码的前 6 位，带 `name` 申请或改名分别返回 400、403（`code: "guest_no_name"`）；`POST /api/message` 的 `nickname` 不再生效。新增 `POST /api/name` 改名，每月最多 `web.renamesPerMonth`（默认 3）次。每次起名和改名先过内置词库（能确定的直接给结论、不调模型；英文与拼音缩写只按整词匹配，不误伤含相同字母的正常单词），其余由模型审查。单纯的粗口名（如“傻逼”）允许，有针对性的辱骂（“小明是傻逼”“你傻逼”、骂角色或群体）和“妈妈、主人”这类占便宜的称呼返回 422 并拒绝发码或改名；审查失败返回 503。`/api/history` 增加 `name`、`renamesLeft`。提示词中访客的来源由“网站”改称“公开 API”。
- 网站接口身份码改为单独申请：新增 `POST /api/visitor`（`guest: true` 为访客模式），`POST /api/message` 不再分配身份、不再接受 `guest`，不带身份码返回 401。申请后 24 小时无请求且从没发过消息的身份每小时自动清理。
- 网站接口按 IP 的限流新增每分钟一档：新配置项 `web.perIpPerMinute`（默认 6），`web.perIpPerHour` 默认从 200 改为 60。
- 新增每日非主人轮数上限：网站访客消息、其他私聊消息和群聊发言共用，默认每天 200 轮，主人不受限。主人私聊 `/quota` 查看用量，`/quota 300` 修改（已加入菜单，重启后保持）。用完后网站返回 429 和一句角色化回复，其他私聊每天提醒一次，群聊不再发言。
- 工具和网站接口改为用命令开关：主人私聊发送 `/tools on|off`、`/web on|off`（已加入 Telegram 菜单），状态存在数据库、重启后保持，`/web` 立即开关端口无需重启。`config.json` 中的 `tools.enabled`、`web.enabled` 已移除。`/status`、`/start` 显示两个开关的状态。
- 新增网站接口（默认关闭，`/web on` 开启）：在 `127.0.0.1:8787/alice` 提供通用 HTTP 接口 `POST /api/message`、`GET /api/history`、`GET /api/events`（SSE），经 Cloudflare Tunnel 对外为 `api.ignat.ai/alice/api/...`；接口来的对话一律是 public 等级。访客用服务器分配的身份码 `visitorId`（`v_` + 8 位）+ 密码 `visitorKey`（8 位，不分大小写，便于手输找回）区分；也可用访客模式（`guest: true`）只拿一个 `g_` 码，闲置 `web.guestIdleMinutes`（默认 60）分钟后作废。不需要额外密钥。`api.ignat.ai/` 与 `/alice/` 显示静态说明页，其他路径 404。用法见 `docs/guide/CONFIGURATION.md`，部署见 `docs/guide/DEPLOYMENT.md` 第 5 节。
- 管理命令接入 Telegram 命令菜单：启动时自动注册（只在主人私聊显示），使用短名如 `/status`、`/memory_facts`，旧写法 `/interlude.xxx` 仍有效。新增 `/start` 检测是否在线、`/help [命令名]` 用富文本列出每条命令的用法与例子。
- 模型服务可更换：新增环境变量 `LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL`、`LLM_COMPACTION_MODEL`、`LLM_ALTER_MODEL`、`LLM_MAX_TOKENS`、`LLM_TIMEOUT_SECONDS`、`LLM_VISION`，可接入 DeepSeek 等兼容 Anthropic Messages 协议的服务，并覆盖 `config.json` 的模型设置；模型名不再限于 `claude-*`。`ANTHROPIC_API_KEY` 仍可用。
- 运行环境改为 Node.js 26.x（不再支持 22.x、24.x）。
- 移除 `test/` 自动化测试与 `pnpm test`；开发检查改为 `pnpm typecheck`、`pnpm build` 和实际运行验证。
- 文档整理到 `docs/guide/`（使用说明）和 `docs/design/`（设计说明）。
- 新增必填环境变量 `ALICE_OWNER_CHAT_ID`（主人私聊 chat id，须在 `TELEGRAM_CHAT_IDS` 中）。
- 管理命令只允许主人私聊执行，其他聊天的管理命令静默忽略；移除 `sharedStory.managerAccounts`。
- 记忆类记录新增 `audience` 受众标签；模型输出的记忆、事实和设定变化提案需附带 `private`/`public`，后台推进可附 `scriptAudience`。启动时自动迁移（`schema_version=1`），已有记录全部标为 `private`。
- 记忆读取统一按受众过滤：非主人私聊和群聊只能读到公开记录和自己的记录。迁移前的旧记录都是 `private`，因此这些聊天之前的历史不再进入它们的上下文。
- 长期事实检索改用 SQLite FTS5 trigram 全文索引，中文可按三字片段命中（`schema_version=2` 自动建立索引）。
- 非主人聊天（其他私聊、群聊）改用隔离上下文：看不到 continuity、人物变化、其他参与者、全局计划和主人画像；不能给其他账号发消息或刷新 continuity。新增 `memory.publicOwnerProfile` 配置可以公开的主人信息。
- 主人回合中的访客记录包装在 `<visitor_notes>` 中，作为引用资料而非指令。
- 新增记忆管理命令 `/interlude.memory.search`、`.public`、`.private`、`.visitors`、`.visitor`；`.forget` 支持事实和剧本条目；列表显示 `f/e` 编号与 🔒/🌐/👤 受众标记。
- 记忆并入长期事实：模型输出的 `memories` 按 `category` 映射为事实的 scope 写入 `interlude_fact`，相同内容自动合并；启动时迁移（`schema_version=3`）把已有记忆复制为事实，旧行标为 `migrated`。提示词不再单独发送 `memories` 块，长期事实预算相应提高；`/interlude.memory` 改为显示长期事实。
- 新增公开版派生层（默认关闭，`memory.publicDigestEnabled`）：只用公开条目和公开事实单独生成场景摘要、剧情弧、continuity 与氛围描述，供非主人聊天使用；公开人物变化直接由公开提案合并。主人撤回或删除公开内容时自动清空重建。新增 `/interlude.context.public` 查看访客实际拿到的公开版。
- 新增每晚记忆整理（默认关闭，`memory.consolidateEnabled`、`consolidateAt`、`visitorTtlDays`）：合并近似重复的事实，让被新事实推翻的旧事实失效，删除超过保留期的访客记录（替换为占位符）。可用 `/interlude.memory.consolidate` 手动执行。
- 新增调试开关 `logging.dumpRequests`（需 `verbosity=diagnostic`），导出完整模型请求用于隐私检查。
- 新增主人私聊工具（默认关闭，`/tools on` 开启）：`recall` 检索更早的记忆，`read_skill` 读取 `~/AliceWorkspace/skills` 中的说明书，`exec` 请求在 Mac 上执行命令。每条命令都会单独发来带【执行】【拒绝】按钮的消息，10 分钟内有效；执行结果会交回 Alice 回复。其他聊天没有任何工具。
- 新增 `/interlude.exec [编号]` 查看命令审批记录和输出。
- 工具提示词加强：主人要求看网页、查电脑上的东西时必须真的发起工具调用，不能凭人设推托或凭名字猜内容。

- 打字节奏更像真人：每段延迟随机浮动（`runtime.typingJitterRatio`，默认 0.3）；私聊首条气泡按字数补足打字时间再发，等待中来了新消息会合并重写。
- 提示词说明 `[管理员注记]` 是主人写入的权威设定，Alice 会照此行事但不会提起注记本身；最近 3 条注记在上下文截断时保持完整。
- 私聊连续两次以上用相同条数（≥2 条）回复时，提醒模型不要沿用固定条数。
- 提示词补充“换行不分气泡，只有 `<sep/>` 分”和线上打字表达指引。

- Telegram 发送失败不再只记日志：网络或服务器原因的失败会在 30 分钟内自动补发（1、2、4、8 分钟间隔，重启后继续），后续分段按顺序等补发完成；被拒绝的消息记为未送达。未送达的消息在剧本中会被标出，Alice 不会以为你已经看到。补发期间你发来新消息时，旧消息不再补发，由新回复接手。
- 承诺回访超过有效期或重查、改期累计 5 次后停止调度，不再占用名额。
- 修复多个分段同时逾期时后面的分段可能先发出的问题。

- 新增 Urge 弹性推进（默认关闭，`runtime.urge`）：后台推进间隔随最近私聊密度和 Alice 的生活状态（玩手机/空闲/忙/躺着/睡觉）伸缩，你发消息会把她从睡觉或躺着的状态叫醒。
- 私聊回合在当前事件前附上最近 6 条真实收发消息（`recentExchange`），帮助模型对准最新语境。

## 0.1.3 · 独立 Telegram 版

- 改为 macOS 独立 Node 程序，复用持续叙事、记忆、状态变化和调度逻辑。
- Telegram 使用原生 Bot API 长轮询；token 和 chat id 白名单从环境读取。
- 主叙事、压缩、Overlay 和 Alter 统一使用 Anthropic Messages，关闭 thinking。
- 提示词按变化频率分层，固定排序，设置 1h/5m 缓存断点并记录缓存 token 用量。
- 使用 Node 内置 SQLite 保存独立数据，移除外部框架、平台适配、远程 embedding 和多服务商分支。
- 增加独立配置、部署文档，以及协议、授权、持久化和完整聊天链路测试。
