# QQ 群单轮问答机器人

群成员在 QQ 客户端 @ 机器人并输入文字，机器人用当前问题和可见群聊历史调用一次模型，只发送一条关联原消息 ID 的被动回复。模型失败时改为发送一条简短提示。同群、同消息 ID 在一个进程内去重 10 分钟，重启后清空。QQ 发送失败只记录阶段。服务独立运行，无需启动 newsbrief。

## TypeScript 架构

实线表示运行时的调用或数据流，虚线表示启动时的模块装配。

```mermaid
flowchart TD
    entry["index.ts · 装配模块、启动 Webhook、停机时等待回复"]
    config["config.ts · 加载环境变量、init.config 和提示词"]
    webhook["QQ 开放平台 · Webhook /qq/callback"]
    groups["groups.ts · 接收群事件、识别提问和指令"]
    store["group-messages.ts · 内存群历史、快照和触发去重"]
    queue["group-reply-queue.ts · 同群串行、跨群并发"]
    reply["groups.ts · 执行回复任务"]
    conversation["conversation.ts · 组装模型消息、解析答复和图片摘要"]
    context["context.ts · 选取群历史、生成逐行文本和当前问题"]
    images["qq-images.ts · 校验附件地址、下载并编码本轮图片"]
    llm["llm.ts · Chat Completions 客户端"]
    format["qq-reply-format.ts · Markdown 和纯文本回复"]
    probe["qq-markdown-probe.ts · Markdown 联调样例"]
    trend["trendradar.ts · 查询 TrendRadar MCP"]
    news["newsbrief.ts · 读取最新简报并分段"]
    model["模型 API"]
    qq["QQ 群消息 API"]

    entry -. 读取配置 .-> config
    entry -. 创建机器人 .-> groups
    entry -. 创建会话处理器 .-> conversation
    entry -. 创建模型客户端并注入会话 .-> llm
    entry -. 按回复格式处理提示词 .-> format

    webhook --> groups
    groups -->|记录有效消息、读取快照并去重| store
    groups -->|提取本轮图片地址| images
    groups -->|有效提问或指令入队| queue
    queue --> reply
    reply -->|群内提问| conversation
    conversation -->|群聊快照和当前问题| context
    conversation -->|按需下载本轮图片| images
    conversation -->|调用注入的客户端| llm
    llm -->|提交消息并按条件启用 DeepSeek 工具| model
    reply -->|新闻指令，优先使用已配置的 MCP| trend
    reply -->|未配置 MCP 时读取已配置的简报| news
    reply -->|前台调试命中探针| probe
    reply -->|组装请求体，按需降级为纯文本| format
    reply -->|发送关联原消息的回复| qq
    reply -->|有摘要时回填原提问，答案发送成功后记入历史| store
```

问答在入队前取得群历史快照，队列最多并行处理四个群。帮助和新闻指令由回复任务直接处理。带图问答只向模型发送本轮图片，后续轮次通过群历史读取图片摘要。

## 本地构建

安装 Node.js 22 和 pnpm 10.25.0，在本项目目录执行：

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

## 前台开发和调试

将 `.env.example` 复制为项目根目录的 `.env`，填写其中六项连接配置。仓库提供 `init.config.example`。开发和调试入口从当前检出的工作目录读取 `init.config`，仅在缺失时从模板创建。之后直接编辑本地 `init.config`。已有部署首次升级时按[配置迁移步骤](docs/deployment.md#首次迁移-initconfig)保留原值。升级时把旧 `.env` 中自定义的普通设置迁到 `init.config`，程序从该文件读取这些设置。安装依赖后运行 `pnpm dev`。开发命令直接运行 TypeScript，输出 Webhook 事件，修改源码会自动重启。修改任一配置文件后重新启动命令。

需要断点时使用 `pnpm debug`，调试器默认监听回环地址 9229。只需单次前台观测时使用 `pnpm probe`。三个入口均使用项目目录的 `.env`，按 Ctrl+C 退出。服务器调试前确认 Webhook 端口 3000 空闲。

## 群回复格式

模型回答默认以 QQ 原生 Markdown 发送。遇到 QQ 明确返回 Markdown 格式或授权错误时，机器人用同一个被动回复关联降级发送一次。可在 `init.config` 设置 `QQBOT_REPLY_FORMAT=text`，然后重启。Android 和 Windows 的实测样例、日志及记录表见 [QQ Markdown 客户端验收](docs/qq-markdown-validation.md)。

## QQ 群新闻指令

发送 `/help` 可查看命令帮助，其中 `/sgn` 对应「本周 Steam 折扣一览」。如果希望从 QQ 群聊指令面板发送 `/help`，在 QQ 开放平台的群聊场景添加该命令。

在 QQ 开放平台的「高级设置 → 菜单与指令 → 群聊场景」启用 `/sgn`。在同一台服务器启动 `newsbrief-api.service`，执行 `curl -fsS http://127.0.0.1:8080/v1/topics` 找到 Steam 游戏折扣主题的 `topic_id`。在 QQ Bot 的 `init.config` 中添加：

```dotenv
NEWSBRIEF_TOPIC_ID=填入返回的64位主题ID
```

重启 QQ Bot，从群聊指令面板发送 `/sgn`。机器人读取该主题最新一期，并按 `QQBOT_REPLY_FORMAT` 回复。新闻较长时最多发四段。省略主题 ID 时仍回复 `no news`。如果取稿服务地址或 QQ 指令有变化，可在 `init.config` 中修改 `NEWSBRIEF_BASE_URL`（默认 `http://127.0.0.1:8080`）和 `NEWSBRIEF_COMMAND`（默认 `sgn`）。

### TrendRadar 热榜和 RSS

在 TrendRadar 仓库的 `docker/` 目录执行 `docker compose up -d trendradar trendradar-mcp`，让抓取服务和 MCP 服务共享 `output/`。同机部署时，在 QQ Bot 的 `init.config` 中添加：

```dotenv
TRENDRADAR_MCP_URL=http://127.0.0.1:3333/mcp
# 可选，填写已配置并抓取的 RSS 源 ID，例如 steam-cn-specials
# TRENDRADAR_RSS_FEED=steam-cn-specials
```

重启 QQ Bot 后继续发送 `/sgn`（如已设置 `NEWSBRIEF_COMMAND`，则使用该命令）。配置 MCP 地址时优先使用 TrendRadar，默认读取最新热榜，填写 RSS 源 ID 后读取该源近 7 天的数据。结果最多 5 条，以纯文本回复。查询不调用模型，也不会触发新的抓取。省略 MCP 地址时，指令按上面的新闻简报配置取稿。

用 `curl -i http://127.0.0.1:8080/v1/topics/<topic_id>/issues/latest` 查看成稿，把 `<topic_id>` 换成实际值。响应中的 `no_issue` 表示该主题还没有成稿。日志中的 `qq_news_requested` 表示识别到命令，`qq_news_replied` 的 `issue_no` 表示 QQ 接受了该期回复。若 QQ 拒绝含原文链接的消息，可核对开放平台的「消息 URL 配置」。

[QQ 开放平台指令配置](https://github.com/tencent-connect/bot-docs/blob/main/docs/README.md#912-指令配置)

## 部署到 Debian VPS

生产由 systemd 从 `/etc/qq-bot/.env` 注入配置，以 `qq-bot-runtime` 运行。部署用户在 `/opt/qq-bot` 安装依赖并构建。管理员完成首次初始化后，执行 `bash deploy/start.sh` 即可启动或重启已构建版本。脚本会在 systemd 单元指定的工作目录预置缺失的 `init.config`。

用 `bash deploy/start.sh status` 查看服务状态，用 `bash deploy/start.sh logs` 查看近期 journal。启动就绪事件为 `qq_webhook_ready`。按 `request_id` 跟踪群消息处理。发送诊断包括消息序号、长度、换行和 @ 标记，API 失败时记录 HTTP 状态、QQ 错误码及追踪 ID。

[部署与验收步骤](docs/deployment.md)

## 系统提示词

将多行提示词写入 UTF-8 文本文件，在 `init.config` 中设置 `LLM_SYSTEM_PROMPT_FILE`。例如本地使用 `LLM_SYSTEM_PROMPT_FILE=system-prompt.txt`，默认读取 `./config/system-prompt.txt`。相对路径从 `QQBOT_CONFIG_DIR` 解析，也可填写绝对路径。

生产环境使用 `qq-bot-runtime` 可读取的独立文本文件，例如由管理员管理的 `/etc/qq-bot-prompts/system-prompt.txt`。API 密钥继续放在 root 专用的 `/etc/qq-bot/.env`。修改提示词后重启服务。省略变量时使用内置群聊规则。明确配置的文件不可读或为空时，服务会在启动时报告配置错误。

## DeepSeek 联网搜索

在 `init.config` 中设置 `LLM_WEB_SEARCH=true`，使用 DeepSeek 官方 Chat Completions 地址和支持联网搜索的模型。官方示例使用 `LLM_CHAT_URL=https://api.deepseek.com/chat/completions` 与 `LLM_MODEL=deepseek-flash`。模型名仍由 `LLM_MODEL` 指定。配置生效需要重启机器人。

开启后，机器人使用 DeepSeek 的深度思考搜索。模型会根据问题决定是否联网，并可在推理过程中多次检索。每次模型请求的超时由 `init.config` 中的 `LLM_REQUEST_TIMEOUT_SECONDS` 设置。模板设置为 120 秒，省略时默认 60 秒。日志中的 `llm_web_search_completed` 表示 DeepSeek 报告完成了一次搜索，群中发送回答正文。设为 `LLM_WEB_SEARCH=false` 或省略该变量可使用普通问答，兼容其他模型供应商。

[DeepSeek Web Tools 文档](https://api-docs.deepseek.com/guides/web_tools/)

使用 DeepSeek 官方 Chat Completions 接口和 `deepseek-flash` 时，当前群 @ 消息包含 HTTP(S) 链接就会为这次请求启用 `deepseek_read_url` 并关闭思考。读链接独立于 `LLM_WEB_SEARCH`，是否打开链接由模型决定。

## 群聊上下文

每次群内 @ 使用触发时的群消息快照。历史按引用链、提问者近期发言及机器人对该用户的回答、其他近期消息的顺序选取，再按时间提交。历史始终用逐行文本传入。每条历史占一行，包含消息编号、时间、发言者、可用昵称、引用和正文。当前问题单独传入，同样标明发言者和引用。群回调提供的 OpenID 用于本地匹配，模型用本次请求内的成员编号区分同名成员。群回调中的 OpenID 无法提供真实 QQ 号。

```text
[#1] 时间=1796371200000 成员2 昵称="小林" 正文="这里有一张截图 [图片]"
[当前问题] 成员1 昵称="小明" 引用=#1 正文="这一步要怎么做？"
```

语音、视频、文件和卡片以类型占位发给模型。有摘要的历史图片用 `[图片摘要：…]` 表示，其他历史图片用 `[图片]` 表示。正文和昵称里的换行会转义在对应行内。只收到附件且没有提问文字时，机器人只记入历史。

在 `init.config` 中设置以下正整数，重启进程生效。

| 参数 | 默认值 | 作用 |
| --- | --- | --- |
| `CONTEXT_MAX_MESSAGES` | 10 | 候选历史条数，上限 2000 |
| `CONTEXT_WINDOW_MINUTES` | 5 | 从触发时间回看的分钟数，上限 1440 |
| `CONTEXT_HISTORY_TOKENS` | 1500 | 历史预算，上限 100000。按历史文本的 UTF-8 字节数估算，长记录可截短 |
| `GROUP_STORE_MAX_MESSAGES` | 200 | 每群缓存条数，上限 2000 |
| `GROUP_STORE_TTL_MINUTES` | 60 | 从接收时算起的缓存有效分钟数，上限 1440 |

### 当前提问的图片输入

使用 DeepSeek 官方 Chat Completions 和 `LLM_MODEL=deepseek-flash` 时，在 `init.config` 设置 `LLM_IMAGE_INPUT=true` 可启用看图，默认关闭。仅从提问者这条群 `@` 消息的顶层附件读取图片，每轮最多 3 张，每张最多 4 MiB。普通群消息、历史图片和引用中的图片只以文本提供上下文。

带图请求使用同一次模型调用取得答复和图片摘要，该轮关闭 DeepSeek 内置联网工具。缓存只将摘要写回原提问，供后续轮次使用。图片字节和下载地址仅用于当前轮，摘要随原消息过期或在进程重启时清除。图片读取失败时，机器人会提示用户重新发送。[DeepSeek Vision](https://api-docs.deepseek.com/guides/vision/)

## 接入 QQ 开放平台

1. 准备域名和有效 TLS 证书。将公网 HTTPS 入口反向代理到本机 3000 端口。SDK 1.2.3 的监听地址覆盖所有网卡，服务器防火墙或安全组需将 3000 端口限制在本机。一个机器人凭据运行一个实例。
2. 例如在该域名的 Nginx HTTPS server 块中加入以下配置，保留原始请求体和签名头，然后检查并重载 Nginx。

   ```nginx
   location = /qq/callback {
       client_max_body_size 1m;
       limit_except POST { deny all; }
       proxy_pass http://127.0.0.1:3000;
       proxy_set_header Host $host;
   }
   ```

3. 打开 QQ 开放平台「开发设置 → 事件订阅与回调」，选择 Webhook、部分接收，只勾选群内 @ 机器人事件 GROUP_AT_MESSAGE_CREATE，保存 `https://你的域名/qq/callback`。SDK 校验签名并处理平台挑战。
4. 在测试群先发普通文字，再用客户端的 @ 功能选中机器人，问“用一句话解释 PWM”。普通文字应静默，提问应在原群得到一次回复。再由两人连续提问，核对各自消息的回复。

保存回调失败时先查证书、路径和签名头；保存成功但机器人静默时，查订阅项、沙箱测试成员和日志。正常业务日志顺序为 `group_at_received`、`model_answered`、`qq_replied`。本地模拟验证和平台真实联调分别进行。

[产品需求](QQBOT-PRD.md) · [开发与验收说明](QQBOT-DEV.md)
