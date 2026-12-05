# macOS 部署说明

## 1. 创建 Bot

在 Telegram 的官方 `@BotFather` 对话中用 `/newbot` 创建机器人，保存它给出的 token。模型 API key 在对应服务商的控制台创建（Anthropic Console，或 DeepSeek 开放平台）。

项目终端中执行：

```sh
pnpm install --frozen-lockfile
cp .env.example .env
cp config.example.yaml config.yaml
```

填写 `.env` 的 `TELEGRAM_BOT_TOKEN`，以及 `LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL`。不要把实际 `.env` 发给别人。

## 2. 获取 chat id

给自己的 Bot 发一句话。在 Bot 尚未运行时，从项目目录执行下面的命令；它只输出待接收消息的 chat id 和聊天类型：

```sh
node --env-file=.env --input-type=module <<'JS'
const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) throw new Error('请先填写 TELEGRAM_BOT_TOKEN');
const response = await fetch(`https://api.telegram.org/bot${token}/getUpdates`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ timeout: 0, allowed_updates: ['message'] }),
  signal: AbortSignal.timeout(15000),
});
const data = await response.json();
if (!response.ok || !data.ok) throw new Error('Telegram 请求失败，请检查 token 或是否有其它接收程序');
const chats = new Map(data.result.filter(u => u.message).map(u => [u.message.chat.id, u.message.chat.type]));
for (const [id, type] of chats) console.log(id, type);
if (!chats.size) console.log('暂无消息；请先给 Bot 发一句话再执行');
JS
```

把自己的 ID 同时填入 `TELEGRAM_CHAT_IDS` 和 `ALICE_OWNER_CHAT_ID`。群聊 ID 可通过先把 Bot 加入群并发送提及 Bot 的消息，以同样方式获取。若 Bot 已设置 webhook，需要先通过 Telegram Bot API 删除 webhook，才能使用 `getUpdates`；本项目正式启动时会自动删除 webhook。

## 3. 填角色并运行

编辑 `config.yaml` 中的 `storyDefaults.characterProfile`，把示例文字替换成角色背景、性格和日常生活。模型在 `.env` 的 `LLM_MODEL` 中填写。

```sh
pnpm build
pnpm start
```

看到连接日志后，在已获授权的私聊中发送消息或 `/doctor`。角色是否立即回复、延迟回复或保持沉默，由原有叙事逻辑决定。

## 4. 停止和重启

按 `Ctrl+C` 会停止接收、取消待执行计时器和请求、关闭可选浏览器与 SQLite。下次 `pnpm start` 会读取原有记录和接收位置。修改 `.env` 或 `config.yaml` 后也需要重启。

程序每天自动备份一次数据库到 `data/backups/interlude-YYYY-MM-DD.sqlite`（启动时和之后每小时检查，按故事时区算日期），只保留最近 14 份。恢复时先停止程序，把要用的备份复制为 `data/interlude.sqlite`，并删掉同目录下的 `interlude.sqlite-wal`、`interlude.sqlite-shm`，再启动。

只运行一个使用该 token 的接收进程。程序没有自动安装登录项或后台服务，关机后需要手动启动。

如需群聊，用 [配置指南](CONFIGURATION.md) 的群聊例子，同时填写环境白名单和群配置。可选浏览功能需要 Google Chrome 位于 `/Applications/Google Chrome.app`，不需要时保持关闭。

## 5. 网站接口与 Cloudflare Tunnel

Alice 运行在**服务器 Mac**上，与已有的 Cloudflare Tunnel `JMComic-Next`（也服务 `comic.ignat.ai`）在同一台机器。Tunnel 是 Cloudflare 提供的“反向通道”：本机的 cloudflared 主动连到 Cloudflare，访客的请求由 Cloudflare 转进来，路由器不用开端口。

`api.ignat.ai` 按路径分给两个地方：`/alice/api/*` 由 Tunnel 转到 Alice；其余路径（`/`、`/alice/` 等给人看的页面）由独立的文档站（`API-Page` 项目，Cloudflare Worker）提供。Alice 自己的说明页只在本机 `127.0.0.1:8787` 上看得到。

1. 在服务器 Mac 上启动 Alice，在主人私聊发送 `/web on`。Bot 回复“已开启网站接口，监听 127.0.0.1:8787/alice”即可；在服务器 Mac 的浏览器打开 http://127.0.0.1:8787/alice/ 能看到说明页。这个开关会保存，之后重启自动开启；发送 `/web off` 关闭。
2. （2026-10-19 已完成）Cloudflare 侧的配置，确认还在即可：
   - Zero Trust → 网络 → Tunnels → `JMComic-Next` → 公共主机名：在 `comic.ignat.ai` 之后有一条 `api.ignat.ai`、路径 `^/alice/api/` → `http://127.0.0.1:8787`。这个 Tunnel 的配置在 Cloudflare 后台管理，服务器 Mac 上的 `~/.cloudflared/config.yml` 不起作用；以后新增服务也在这里加一条路径规则。
   - DNS：`api.ignat.ai` 是指向该 Tunnel 的 CNAME（橙色云），与 `comic.ignat.ai` 相同。因此文档站**不能**给这个域名绑定自定义域名（Custom Domain），只能用路由（Route）。
   - Workers 路由：`api.ignat.ai/alice/api/*` → 无（None），`api.ignat.ai/*` → `alice-api-docs`（由 `API-Page` 的 `sh scripts/deploy.sh` 创建）。更具体的路由优先，所以接口请求不经过文档站，Alice 收到的 `CF-Connecting-IP` 仍是访客的真实 IP。
3. 检查：
   - `https://api.ignat.ai/` 和 `https://api.ignat.ai/alice/` 显示文档站；
   - `https://api.ignat.ai/xxx` 显示文档站的 404 页；
   - `curl -i 'https://api.ignat.ai/alice/api/history?visitorId=v_0000000000000000'` 返回 JSON 的 401（身份号不存在）。返回 HTML 404：None 路由没建好，请求被文档站截走了；返回 502：Tunnel 通了，但服务器 Mac 上的 Alice 没运行或没 `/web on`。
4. 建议在 Cloudflare 控制台 → 安全性 → WAF → 速率限制规则，给以 `/alice/api/` 开头的路径加一条限流（免费版可建 1 条）。

开机自启、Tunnel 与连接由你自己的系统管理，Alice 本身不负责；按你的方式启动 `pnpm dev` 或 `pnpm start` 即可。

## 6. 多模型路由的外部上限

写了 `llm` 段并用 Gemini 与 DeepSeek 时，宿主会按 `budget` 控制花费，但估算有误差，还需要两道你在服务商后台手动设置的硬上限：

1. Gemini 用两个 Google 项目：免费 key 所在的项目**不要开结算**（开了就不再是免费层）；付费 key 放在另一个项目。
2. 在 AI Studio 给付费项目设消费上限，金额等于赠额（与 `budget.monthlyUsd` 一致）。
3. DeepSeek 账户只充值、不开自动续费，余额本身就是上限。
4. 启用免费 key 处理访客前，网站告知要写明“对话会交给第三方 AI 模型服务处理”（内置说明页已写；Alice-Web 门前告示与 API-Page `/alice/` 需在各自项目里补上）。

每月对一次账：在主人私聊发 `/route` 看宿主估算，与 AI Studio、DeepSeek 后台比较；差得多时用 `/route spend <美元> <provider>` 校准。
