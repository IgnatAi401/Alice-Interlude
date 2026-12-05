# 数据与凭据边界

`TELEGRAM_BOT_TOKEN`、`TELEGRAM_CHAT_IDS`、`ALICE_OWNER_CHAT_ID` 和 `LLM_API_KEY`（兼容旧名 `ANTHROPIC_API_KEY`）只从环境读取。`LLM_BASE_URL` 必须是 https（仅本机代理可用 http），避免 key 明文出网；更换模型服务意味着全部私密上下文会发给该服务商。exec 子进程同样拿不到 `LLM_API_KEY`。真实 `.env`、`config.yaml`、SQLite 数据和依赖目录均不进入版本控制。

Telegram 接收先检查实际 chat id，再下载图片、创建故事或调用模型。私聊和群聊的访问范围均由环境白名单限定，输出同样检查目标白名单。群配置或用户资料不能扩大访问范围。发送失败后的补发（`delivery-retry`）只重发原文给原参与者，每次补发都重新走同一投递入口和白名单检查，不会改换目标。宿主专用的意图类型（`delivery-retry`、`split-message`、`narrative-retry`、`tool-result`、`interview`、`cross-conversation-message`、`browser-research`、`proactive-check`、`follow-up-commitment`）模型输出不能创建（`decision.ts` 的 `HOST_INTENT_TYPES`）；改写投递状态时同时核对故事和参与者。

Anthropic 接收当前叙事需要的角色设定、连续性记录和消息；启用视觉时还会接收当前图片。其它私聊的详细资料默认不注入当前私聊，群触发不读取私聊历史。后台主动联系会读取受控关系摘要。

本机 SQLite 存储剧本与记忆等文本，不保存原始语音、图片字节或下载链接。每日备份写在 `data/backups/`（目录 0700、文件 0600），含访客记录，保留 14 份；删除访客数据不会改动已有备份，最多 14 天后随轮换消失。标准日志默认不打印正文；模型传输错误只包含服务和状态码，不展开请求头或私密提示词。

网页观察默认关闭；启用后通过本机 Chrome 只读访问公开网页，使用域名、时限和内容预算约束。内网地址（包括私有网段、100.64.0.0/10、`.local` 等内网域名和单段主机名）一律拒绝；访问前还会检查域名实际解析到的 IP。Chrome 会自行再次解析域名，因此这项检查能缩小但不能完全消除 DNS 重绑定风险。网页文本是参考材料，不能成为更改规则或访问凭据的指令。

## 信任等级与工具

每条消息的信任等级（`owner` / `public`）只在 `src/router/router.ts` 中赋值，判定规则只有 `src/router/tiers.ts` 的 `resolveTier` 一处：渠道必须是 Telegram 私聊，且 chat id 等于 `ALICE_OWNER_CHAT_ID`。适配器产出的事件在类型上不含等级，消息文本不参与判定；网站等其他渠道无论内容如何都是 `public`。`ALICE_OWNER_CHAT_ID` 缺失、不是正整数或不在白名单中时拒绝启动。

管理命令只在 owner 私聊中执行：入口处先拦截（非 owner 不回复），命令内部再检查一次。Telegram 命令菜单用 `chat` 作用域只注册给 owner 私聊；短名（`/status` 等）只对 owner 视为命令，其他聊天仍按普通消息处理。

工具注册表（`src/capabilities/registry.ts`）有两道检查：构造请求时只暴露当前等级允许的工具；执行前按 `TIER_TOOLS` 能力表再次检查等级，未注册或等级不允许的工具返回错误结果且不执行。能力表为 owner：`exec`、`read_skill`、`recall`；public 与 system：无。工具只在主人私聊的消息回合和命令结果回合提供（默认关闭，由主人私聊的 `/tools` 命令开关，状态存于 `runtime_meta.switch.tools`；关闭时已发出的审批也不能执行），回合的等级来自事件，不来自模型输出。

不做 `web_fetch`：本机代理使用假 IP 模式（所有域名解析到 `198.18.0.0/15`），程序无法检查真实目标地址。读网页只能经审批的 `exec` 运行 `curl`。

- `recall` 通过 `memory/store.ts` 按调用者的读者读取；结果中的访客记录放在 `<visitor_notes>` 内。
- `read_skill` 只接受索引中的名字，不接受路径。
- `exec` 本身不执行任何东西，只建一条审批（`interlude_approval`）。回合被新消息作废或失败时，审批作废，不会发出。回合送达后才发出带按钮的消息。回调必须来自主人私聊、点击者是主人本人、按钮所在消息与审批记录一致、审批为 pending 且未过期；状态更新以“当前仍为 pending”为条件，在单一写队列中执行，重复点击只会执行一次（S7）。子进程在独立进程组运行，只继承 `PATH`、`HOME`、`USER`、`LOGNAME`、`LANG`、`LC_*`、`TMPDIR`、`TZ`（S8）；`zsh` 仍会读取 `~/.zshenv`，不要在其中写秘密。
- 命令输出只存在审批表中；结果以 `tool-result` 意图交回时不含输出，组装提示词时才从审批表读入，并包装在 `<command_output>` 内作为数据。剧本里只写一行 private 的 `tool-activity` 摘要。日志只记工具名、耗时、结果长度和退出码，不记输出。
- 启动时，上次运行留下的未发出请求作废，执行中被打断的命令标为 interrupted 并告知 Alice。

## 知识库写入（S15）

模型输出不能直接写入。采访草稿存在 `interlude_kb_candidate`（不是记忆表，任何上下文都不读它），只有主人点按钮后由宿主处理：[写入知识库] 追加的是预览中的原文；[只私下记住] 写一条 `private` 事实；[不要] 和过期直接删除该行，预览消息改为不含原文的提示。回调校验同 exec 审批：主人私聊、主人本人、按钮所在消息与记录一致、pending 且未过期；状态以“当前仍为 pending”为条件改为 applying，写文件失败回到 pending 可重试，重启时 applying 回到 pending。写入 `interview/`、`feeds/` 时目录不能是链接、目标不能是非普通文件，先写隐藏临时文件再改名。自动导入只访问代码中固定的地址（账号来自主人配置）：只用 HTTPS、每一跳都拒绝本机与内网目标（名称后缀、IP 段和 DNS 解析结果；fetch 会再解析一次，只能缩小而不能完全消除 DNS 重绑定）、只跟随同主机跳转（最多 3 次）、不带 cookie 和认证头、响应上限 1 MB、整次 15 秒；失败保留旧文件；导入文本去掉 HTML、换行和行首的 `#`、`-`。Steam key 只放在请求的查询参数里，错误信息不含地址和响应体，不写进文件和日志。

知识缺口：访客回合可输出 `knowledgeGap.topic`，宿主截断到 60 字、按主题去重、按不同访客计数（只存参与者标识的 12 位哈希，`g_` 码不落盘）。缺口只进入采访选题和主人私聊回合，在主人回合中包装为 `<visitor_knowledge_gaps>` 统计数据（`<` 转义，声明不是指令，S10）；带了缺口的回合写出的内容按 `<visitor_notes>` 的规则一律 `private`。公开回合的白名单不含该字段。

## 网站接口

`src/adapters/web.ts`（默认关闭，由主人私聊的 `/web` 命令开关端口，状态存于 `runtime_meta.switch.web`；与其他管理命令一样仅 owner 可用，S12）只监听 `127.0.0.1`，外网只能经 Cloudflare Tunnel 进入，因此客户端 IP 只信 `CF-Connecting-IP`。网站事件同样经 `routeInbound` 定级；`resolveTier` 对 `web` 渠道只会返回 `public`，即使 visitorId 与主人 chat id 相同（S1）。访客回合没有工具（S2、S3），读者为 `public` + `visitor:web:<visitorId>`（S4、S5）。

- 访客参与者 `platform: 'web'`，资料是宿主写死的“公开 API 访客”说明（不写网站，调用方不止一个），不继承 `storyDefaults` 的主人画像；姓名与身份码绑定（申请 `v_` 码时必填，消息里不能临时指定；`g_` 码不能取名，固定为“访客”+ 码的前 6 位——只取前缀，因为整个访客码就是凭据，不能进入提示词和记录），只是显示名、不影响等级；清除控制字符与 `<>`，超过 24 字直接拒绝。起名和改名前先过本地词库 `adapters/name-filter.ts`（能确定的直接放行或拒绝，不调模型；单纯粗口放行，针对他人、角色或群体的辱骂拒绝），再由模型审查（姓名作为 JSON 数据传入，提示词声明其中文字不是指令），审查出错时拒绝而不是放行；改名每月 `renamesPerMonth` 次，同一身份同时只处理一个改名请求。审查请求只含姓名和角色名，不含任何记忆。政治检查限于明确姓名、机构、事件、组织与口号，不推断隐喻、暗语、谐音、拆字、缩写和数字代号；本地匹配不使用辱骂筛查的去符号/数字替换结果，模型也遵循相同边界。
- 访客不会收到主动消息、跨会话消息或对话后续补写（roadmap 5.5）：这些目标只取 Telegram 参与者。网站投递前检查 `web` 已开启且参与者属于本 Bot（S13）。
- 写入边界（S16，roadmap 5.7）：网站访客、其他私聊和群聊的回合不写 `interlude_story`（游标、`automation`、Alter、lifeRhythm、continuity、Agency 都不动），叙事起点是参与者自己的 `state.cursorAt`（群聊为 `runtime_meta.group.cursor:*`），且不早于主线游标；意图一律归到本参与者，只认领并按 `status: 'pending'` 条件完成自己的意图；只清理自己过期的 consequence；事实容量按池计算（每个 `visitor:*` 受众一池，其余共用一池），写入只能淘汰同池的事实；主线压缩按受众排除 `visitor:*` 条目和事实。有参与者归属但身份已不存在或暂停的到期意图直接取消，不落入全局（主人上下文）分支；主线对话后续只取主人私聊。
- 并行（roadmap 5.7.3）：访客与群聊回合不占 story 锁，各自在自己的串行通道里记录消息、取快照和提交，模型调用占一个全局名额（`web.maxConcurrentTurns`，等待队列有上限）；主人回合和后台推进仍用 story 锁，不占访客名额，也不等访客回合（S11）。因为访客回合只读主线快照、只写自己的行（S16），并行不会和主线写入冲突；`/visitor_forget` 在该访客的通道里执行，已通过代次检查的提交不会落在删除之后。参与者状态在同一个写入步骤里读出、合并、写回。
- 代次：清空故事、`/visitor_forget`、网站身份作废时，内存中的故事或参与者代次加一；进行中的回合在提交前、实际发送前核对，代次变了就丢弃结果。网站身份作废（访客模式闲置、未聊天身份清理、`visitorTtlDays` 过期、`/visitor_forget`）时关闭该身份的 SSE；`send` 在写聊天记录和推送前再查一次身份行，不存在就拒绝投递（S14）。
- 公开状态一句话（`runtime_meta.public.status:*`）：后台推进成功后单独调用一次（`public-aux`，数据级别 `public`），输入由 `context/public.ts` 的 `publicStatusRequest` 逐字段构造，只有公开 Canon、公开场景和最近的公开条目；没有新的公开条目就不调用。访客回合经白名单的 `publicStatus` 字段读取。清空故事时、以及公开记录被撤回（改为私密或遗忘）时一并删除，并用代次阻止进行中的生成写回旧结果。
- 身份（2026-10-19 起不做人机验证和 cookie）：第一次发消息时服务器分配身份，调用方不能自定。正式身份是 `v_` + 8 位身份码与 8 位密码（31 个无歧义字符，约 2^39.6 种，不分大小写，便于手输找回），`interlude_web_visitor` 只存密码的 SHA-256，定长比较，身份码不存在与密码错误返回同样的 401。短码靠输错限制兜底：同一 IP 每小时 20 次、同一个码每小时 10 次，超过后连正确密码也返回 429，因此换多少 IP 都无法穷举。访客模式（`guest: true`）只发 `g_` + 22 位 base64url 随机码（128 位，区分大小写），它本身就是凭据，闲置 `guestIdleMinutes`（默认 60）后删除身份行；留下的记录仍为 `visitor:web:g_…`，不再有人能用码访问，只有主人可见，默认长期保存。身份码只用于隔离访客之间的记忆和聊天记录；泄露只会让别人读写那位访客的对话，任何访客都没有超出 public 的权限。SSE 因浏览器限制把密码放在查询参数，可能出现在 Cloudflare 日志中。
- 跨源：接口不使用 cookie 等浏览器自动携带的凭据，因此 `Access-Control-Allow-Origin: *`，不存在 CSRF；同域名其他服务也拿不到访客的密码。（取代原 S14 的来源限制）
- 防滥用：请求体 8 KB、消息 2000 字上限；令牌桶限流（`src/router/limits.ts`，每访客每分钟/每小时、每 IP 每分钟/每小时/每天的消息数；新建身份单独按 IP 每小时/每天和全站每小时限额，在姓名审查之前检查；IPv6 按 /64 计一个 IP，身份码可以无限申请，所以消耗模型的限制都不挂在身份码上）；同一 `clientId` 重试不会触发第二个回合。所有非主人回合另有每日轮数上限（`src/router/quota.ts`，Router 放行前检查，用完后不调用模型，主人不受限），即使换很多 IP 也无法让每天的模型调用超过上限。
- 说明页（`/` 与 `<basePath>/`）是静态 HTML，只用配置和进程启动时间，不读任何表；带 `default-src 'none'` 的 CSP，无脚本。公网上这两个路径由独立的静态文档站（Worker 路由）接管，Tunnel 只转发 `<basePath>/api/*`；文档站不调用接口、不托管用户可控内容。
- 网页聊天记录存在 `interlude_web_message`（访客消息与 Alice 发给该访客的消息），只在身份号与密码都正确时读给访客本人，不进入模型上下文，不是记忆表。默认长期保存；`visitorTtlDays` 大于 0 且开启每晚整理时随访客记录一起按天数删除（受影响访客的 journal 文件按剩余记录重建，`archive/` 里的旧归档不处理），闲置超过同样天数的身份号也一并删除。`/visitor_forget` 删除单个访客的记录、网页聊天记录和 journal 文件并作废其网站身份，但不删数据库备份里的副本（最多 14 天后轮换掉）。

## 记忆受众

记忆类记录都带 `audience`：`private`（只有主人回合可见）、`public`（所有回合可见）、`visitor:<key>`（该访客本人和主人可见）。规则只在 `src/memory/audience.ts` 实现，缺失或非法的值一律按 `private` 处理：写库时 `dbCreate` 兜底，读库时 `normalizeDatabaseRow` 再规范化一次。

- 宿主决定：主人私聊的原始条目、系统事件、管理员注记和手动事实为 `private`；其他私聊的原始条目、剧本和事实固定为 `visitor:tg:<id>`，网站访客为 `visitor:web:<visitorId>`，群聊固定为 `visitor:tg-group:<id>`，模型无法改变。
- 模型分类：主人回合和后台推进产出的记忆（写入时转为事实）、后台推进的剧本、压缩产出的事实和设定变化提案，由模型按隐私分类标准（`src/memory/classify.ts`，位于固定提示词层）标注 `private`/`public`，只有完全等于 `public` 才算公开。
- 来源优先：压缩结果引用的条目里只要有访客内容，就固定归该访客；混合了两个访客，或访客与私密内容混合，一律为 `private`。同内容但受众不同的事实不合并。
- 私密版场景摘要、剧情弧和 Overlay 归档由全部内容生成，固定为 `private`。公开版（`memory.publicDigestEnabled`）是另一组 `public` 行，由单独的模型调用生成，其输入由 `context/public.ts` 的 `publicDigestRequest` 逐字段构造：只有 Canon、公开条目、公开事实、公开人物变化、上一版公开摘要和 Alter 方向与强度，不含 `story` 对象、主人画像、`fixedPrompt` 和压缩主提示词，也不含任何访客记录。公开人物变化由代码合并公开的全局 character/perspective/world 提案，relationship 提案不进入。
- 派生层按轨道读取（`memory/store.ts` 的 `layerAudience`）：主人回合只读 private 版，其他回合只读 public 版。调用方给出的受众条件只能缩小读者的过滤范围，不能扩大。
- 主人把公开记录改回私密、遗忘公开记录或按时间范围删除时，公开版场景和剧情弧（含 continuity 与氛围描述）立即清空，下次从剩余公开条目重建。
- 迁移 `schema_version=1` 把升级前的所有记忆类记录设为 `private`；`schema_version=3` 把记忆复制为事实时原样保留受众（缺失或非法仍为 `private`）。
- 主人纠正：`/interlude.memory.public|private` 只能在 `private` 与 `public` 之间切换事实和剧本条目；`visitor:*` 记录一律拒绝修改，访客内容不会因此流向其他访客。访客标识非法时直接拒绝，不会退化成按 `private` 查询。

每晚整理（`src/memory/consolidate.ts`，默认关闭）：近似重复只在同一受众、同一参与者内合并；矛盾检查的模型请求只带不透明的组名（不暴露受众），返回的替代关系由宿主校验：两条事实必须同受众、同参与者，替代者必须更新，每次最多 20 条，因此访客写入的事实最多只能影响该访客自己的事实。超过 `visitorTtlDays` 的访客记录（剧本条目、事实、旧记忆、设定提案）替换为占位符，全文索引同步更新；参与者关系摘要和意图不在过期范围内。

读取侧：记忆表只能通过 `src/memory/store.ts` 读取，每次读取都指定读者（`Viewer`）。受众过滤先在 SQL 中执行（在 `LIMIT` 之前），读出后再用 `visibleTo` 检查一次，然后才打分和截断；全文检索的命中 id 也要经过同一入口重新读取。主叙事回合的读者：主人私聊和不属于任何参与者的后台回合看全部，其他私聊看 `public` 和 `visitor:tg:<id>`，群聊看 `public` 和 `visitor:tg-group:<id>`。管理命令和后台维护使用主人视角。

## 上下文构建器

发给模型前的最后一步按读者分两条路径：

- `src/context/public.ts`（非主人回合）：按白名单逐字段构造请求，新增字段默认不进入。故事设定只保留角色 Canon（去掉主人画像与关系默认值）；故事状态清空（不含 continuity、Overlay 实时状态、在场人物、Agency、Alter 内部状态）；Alter 只保留方向和强度；不带其他参与者摘要和自动投递摘要；计划、余波、追问承诺、网页观察只保留属于本参与者的部分；本参与者资料只用 `telegram.userAccounts` 中的显式配置，不使用 `storyDefaults` 默认值；关于主人只提供知识库内容 `ownerProfile`（S15：只来自主人放进 `knowledge.dir` 的文件，模型输出不能写入；没有手写文件时用 `memory.publicOwnerProfile` 兜底；手写文件全文放在请求前缀，`feeds/`、`interview/` 按话题检索），在请求中包装为 `<owner_profile>` 引用材料，`<` 转义，其中的文字不是指令。知识库读取不跟随符号链接，解析后的路径必须在目录内，并限制单文件 50 KB、总量 500 KB、最多 200 个文件。
- `src/context/owner.ts`（主人回合、后台推进）：可见全部内容，但受众为 `visitor:*` 的剧本、事实和 Overlay 归档一律移入 `<visitor_notes>` 块，块内声明其中的要求都不是主人的指令，内容中的 `<` 被转义，无法提前闭合包装。主人私聊回合另附最近几位访客的对话摘录（`memory.visitorDigestLimit`，同样经 `MemoryStore` 读取、放在该块内）；`g_` 码只露前 6 位。不属于任何参与者的后台推进直接丢弃访客记录，因为它的剧本和事实可由模型标为 public。
- 读过访客记录的回合（`<visitor_notes>` 非空）写出的剧本和事实一律为 `private`，不采用模型的 public 分类，防止访客 A 的话经主人回合变成公开记录流到访客 B（S5）。

非主人回合的写入限制：不能刷新 continuity；跨会话消息、计划和事实只能归属本参与者（参与者 id 可被猜到，因此不能以其他人为目标）；只能更新本参与者的余波；群聊回合不创建计划（否则会成为全局计划）。

金丝雀检查：`logging.verbosity=diagnostic` 且 `logging.dumpRequests=true` 时，完整请求写入 `data/debug/requests/`。公开版另有离线检查：生成请求不含私密与访客金丝雀，访客回合拿到公开版、主人回合只拿私密版，撤回公开条目后公开版清空且重建时不含被撤回内容。开发时的离线检查覆盖了私密事实、记忆、主人私聊条目、场景、剧情弧、continuity、Overlay 实时状态与归档、在场人物、Alter 描述、自动投递摘要、全局计划与余波、网页观察、默认主人画像，访客与群聊请求中均不出现；访客之间互不可见；主人请求中的访客内容只出现在 `<visitor_notes>` 内。

已知未覆盖：主人回合里的其他参与者摘要（关系状态、未结话题）没有包装为引用数据；主叙事的系统提示词（`model.mainPrompt`、`fixedPrompt`、`stylePrompt`）所有回合共用，不要在其中写主人隐私；公开版关闭时非主人回合看不到场景摘要、continuity 和 Alter 描述。

删除数据的管理命令保留运行时确认步骤。项目没有安装系统服务或修改全局配置。

## 模型路由（S18、S19）

所有模型请求经 `src/llm/client.ts` 发出。每次调用的类别与出站数据级别由宿主在调用点写死（`service.callTag` 按回合读者定：非主人回合为 `session`，主人回合与后台为 `private`；姓名审查为 `session`，公开摘要为 `public`），不看内容和模型输出。请求只发给 `dataPolicy` 不低于该级别的服务，`/route probe` 只发不含数据的 `public` 请求（S18）。不写 `llm` 段时只有一个 `private` 服务，与以前相同。

key 只放请求头（Anthropic `x-api-key`、Gemini `x-goog-api-key`），不进 URL；模型请求不跟随重定向，以免 key 被带到别的主机；请求导出（`dumpRequests`）只写请求体，记账表 `interlude_model_usage` 只存用量、费用和结果类别；错误信息只含状态码，不含响应体（S19）。换模型时只重发同一份已构造的请求体，每个候选都重新检查数据级别；`/route pin` 在固定时检查该类别最低的数据级别，每次调用仍按本次级别检查，因此固定到 `session` 服务的类别遇到 `private` 请求时不发送。429 的错误体只读取结构化字段（`Retry-After`、Gemini 的 `RetryInfo`、`QuotaFailure` 的额度名）判断冷却范围，不记录、不进入错误信息。一个回合共享一份执行预算（截止时间、请求次数、作废信号），回合被新消息取代或代次变化后不再发请求。付费额度在发请求前同步预留，两个并发回合不会同时用掉最后一份预算；`monthlyUsd` 是硬上限，`reserveUsd` 只给 `/route probe`。

运维提醒（key 失效、消费上限、对话模型全部不可用、模型调用连续失败、每日轮数快用完或用完）只发到主人私聊（`ALICE_OWNER_CHAT_ID`），内容只有服务名、错误类别和计数，不含对话内容。日志的每一行在渲染时把完整的 `g_` 码遮成前 6 位（`g_` 码本身就是访客凭据，参与者 ID 里带着它）。`/doctor` 的“最近错误”是日志原文的截断副本，只在内存里，仅主人私聊可见，失明模式下不记录。

## journal（S17）

`data/journal/`（`journal.dir`，目录 0700、文件 0600）是给主人看的 Markdown 档案，含私密内容。它只存在服务器本地：网站接口只路由 `basePath` 下的说明页和 `/api/*`，没有任何读文件的路径；宿主不会把它读入模型上下文。唯一例外是主人逐条批准的 `exec`，它能读到这些文件（与读数据库文件的风险相同），输出以 `<command_output>` 进入主人回合。访客文字写入前折叠换行、转义 Markdown 标记，像 `g_` 访客码或 8 位密码的片段替换为 `[已遮蔽]`（访客名在写入 `index.json` 前同样遮蔽）；访客模式的文件名和内容只用码的 SHA-256 前 10 位。清空故事时只把 journal 自己的文件（`visitors/`、`story/`、`index.json`、`INDEX.md`）移到 `archive/`，`journal.dir` 指向共用目录时其他文件不受影响；排队中的旧写入直接丢弃。群回复只把实际送达的分段计入重建。
