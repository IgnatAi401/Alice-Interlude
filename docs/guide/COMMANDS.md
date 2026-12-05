# Telegram 管理命令

在主人私聊（`ALICE_OWNER_CHAT_ID`）中发送。启动时 Bot 会自动把命令注册到 Telegram 菜单（只在主人私聊里显示，无须找 BotFather），输入 `/` 即可选择。菜单用短名，如 `/memory_facts`；旧写法 `/interlude.memory.facts` 仍然有效。其他聊天发送的管理命令会被静默忽略（短名在其他聊天里按普通消息处理，与以前一致）。失明模式或 `runtime.ignoreCommandMessages=false` 时关闭这些命令并清空菜单。

`/start` 检测 Bot 是否在线；`/help` 显示每条命令的详细用法和例子，`/help memory_add` 只看一条。

| 命令 | 用途 |
| --- | --- |
| `/start` | 检测是否在线，显示运行概况 |
| `/help [命令名]` | 全部命令的详细用法 |
| `/doctor` | 检查角色设定、权限和模型；附今日非主人轮数余量、待审批命令数、最近的警告与错误 |
| `/story_start` | 手动创建共享主剧本 |
| `/status` | 查看故事和模型状态 |
| `/tools [on/off]` | 查看或开关主人私聊工具（recall、read_skill、exec），重启后保持 |
| `/web [on/off]` | 查看或开关网站接口，立即开关端口，重启后保持 |
| `/route [probe]` | 查看模型路由、冷却与停用、免费额度、预算与平摊线、今日次数与费用、最近错误；`probe` 给每个模型发一个极小请求检查可用性，通过后解除停用 |
| `/route spend <美元> [provider]` | 把后台账单上本账期的实际花费记为基线，之后只叠加新请求；只有一个带预算的服务时可省略 provider |
| `/route pin <类别> <模型\|auto>` | 测试用：把一类调用临时固定到某个模型（只在内存，重启失效），`auto` 恢复；每次调用仍检查数据级别 |
| `/kb` | 查看主人知识库：目录、文件、块数、读取警告、自动导入结果、待确认候选、访客知识缺口 |
| `/kb_reload` | 重建知识库索引（改文件会自动生效，一般不需要） |
| `/kb_feeds` | 立即抓取已开启的公开来源，写入 `feeds/` |
| `/kb_interview` | 立即安排一个采访问题（不受每天次数和时间段限制） |
| `/kb_gaps_clear` | 清空访客知识缺口统计 |
| `/quota [上限]` | 查看今日非主人轮数用量，或修改每日上限（默认 200，0 表示暂停所有非主人回合），重启后保持 |
| `/pause`、`/resume` | 暂停、恢复处理 |
| `/advance` | 补写生活到现在 |
| `/timeline [条数]` | 查看近期记录 |
| `/memory [条数]` | 查看与当前私聊最相关的长期事实 |
| `/context` | 场景、长期事实与人物变化 |
| `/context_public` | 访客和频道回合拿到的公开版场景、剧情弧、continuity 与人物变化 |
| `/compact` | 立即整理已发生的剧本 |
| `/setup <JSON>` | 修改当前故事设定 |
| `/script [条数]` | 查看原始剧本条目 |
| `/script_note <正文>` | 写入管理员注记 |
| `/memory_facts [条数]` | 查看长期事实及编号 |
| `/memory_add <scope> <正文>` | 添加事实；scope 为 character/world/relationship/event/promise |
| `/memory_search <词>` | 全文搜索事实和剧本条目 |
| `/memory_public <编号>` | 把记录设为公开（访客和频道可见） |
| `/memory_private <编号>` | 把记录设为私密（只有主人回合可见） |
| `/memory_forget <编号>` | 事实标为失效；剧本条目替换为占位符（需确认） |
| `/memory_consolidate` | 立即执行一次每晚记忆整理（需确认） |
| `/memory_visitors` | 最近的访客（其他私聊、群聊） |
| `/memory_visitor <标识>` | 某个访客的记录；标识形如 `tg:123`、`tg-group:-100123` |
| `/visitor_forget <标识>` | 删除某个访客的剧本、事实、网页聊天记录和 journal 文件，网站身份码随之作废（需确认）；网站访客写 `web:v_…` 或 `web:g_…` |
| `/journal_rebuild <标识>` | 从数据库重建某个访客的 journal 文件 |
| `/exec [编号]` | 查看最近的命令审批；带编号时显示命令全文和输出 |
| `/memory_intents [条数]` | 查看待执行计划 |
| `/memory_cancel <编号>` | 取消计划或延迟消息 |
| `/memory_patches [条数]` | 查看设定变化提案 |
| `/memory_reject <编号>` | 拒绝尚未应用的提案 |
| `/overlay_status` | 查看人物变化及摘要 |
| `/overlay_compact` | 只压缩设定变化 |
| `/overlay_clear <target>` | 清理变化；target 取 character/world/relationship/all |
| `/purge_range <起始ISO时间> <结束ISO时间>` | 删除时间范围内的数据 |
| `/purge_all` | 清理历史并按当前配置重建初始设定 |
| `/database_clear` | 清空本地叙事数据 |

**记录编号**：`f12` 是事实（纯数字 `12` 或 `#12` 也按事实处理），`e34` 是剧本条目。列表中的标记：🔒 私密、🌐 公开、👤 某个访客。访客记录的受众由程序固定，不能用 public/private 修改。

方括号表示可选参数，不需要把括号发给 Bot。涉及大范围删除的命令会要求 60 秒内回复 `y` 或 `n`；这是运行中的数据操作确认。
