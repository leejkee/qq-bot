# QQ-Assistant-Bot

群成员在 QQ 客户端 @ 机器人并输入文字，机器人用当前问题和可见群聊历史调用一次模型，只发送一条关联原消息 ID 的被动回复。模型失败时改为发送一条简短提示。同群、同消息 ID 在一个进程内去重 10 分钟，重启后清空。QQ 发送失败只记录阶段。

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
    news["rss/news.ts · 按主题查询本地采集记录"]
    rss["rss/service.ts · 定时采集和投递 RSS"]
    rssConfig["rss/config.ts · 读取订阅 JSON 并校验主题与来源"]
    rssText["rss/template.ts · 校验并渲染纯文本模板"]
    rssParser["rss/parser.ts · 保留正文与媒体资源"]
    rssState["rss/store.ts · 采集记录与投递进度"]
    rssSender["qq-rss-push.ts · QQ 群文字与图片推送"]
    model["模型 API"]
    qq["QQ 群消息 API"]

    entry -. 读取配置 .-> config
    entry -. 创建机器人 .-> groups
    entry -. 创建会话处理器 .-> conversation
    entry -. 创建模型客户端并注入会话 .-> llm
    entry -. 按回复格式处理提示词 .-> format
    entry -. 启用时启动定时任务 .-> rss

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
    reply -->|新闻指令| news
    config --> rssConfig
    rssConfig --> rssText
    news --> rssText
    rss --> rssText
    news --> rssState
    rss -->|解析 Feed| rssParser
    rss -->|按主题生成中文标题| rssSummary["rss/summary.ts"]
    rssSummary -->|禁用搜索和链接读取| llm
    rss -->|记录条目和投递进度| rssState
    rss -->|待发文字和图片| rssSender
    groups -->|新闻查询附图| rssSender
    rssSender -->|发送 Markdown 图文| qq
    reply -->|前台调试命中探针| probe
    reply -->|组装请求体，按需降级为纯文本| format
    reply -->|发送关联原消息的回复| qq
    reply -->|有摘要时回填原提问，答案发送成功后记入历史| store
```

问答在入队前取得群历史快照，队列最多并行处理四个群。帮助和新闻指令由回复任务直接处理。带图问答只向模型发送本轮图片，后续轮次通过群历史读取图片摘要。

## 从 npm 安装

GitHub Actions 将 TypeScript 编译为可直接运行的 Node.js 应用。发布后，在独立的应用目录执行以下命令。需要 Node.js 22 或更高版本。

```sh
npm install --prefix . --save-exact @leejkee/qq-bot@latest
./node_modules/.bin/qq-group-bot
```

启动前在进程环境中设置 `BOT_APPID`、`BOT_SECRET`、`BOT_SANDBOX`、`LLM_CHAT_URL`、`LLM_API_KEY` 和 `LLM_MODEL`。首次启动会在当前工作目录生成缺失的 `init.config`，需要该目录的写权限。RSS 示例位于 `node_modules/@leejkee/qq-bot/rss-sources.example.json`。

已有 systemd 服务切换到 npm 包的步骤见[部署手册](docs/deployment.md#npm-install)。

### 通过 GitHub Actions 发布

向 `main` 提交代码或发起 PR 会触发类型检查、测试、打包和安装验证。发布正式 GitHub Release 时，标签必须与 `package.json` 版本一致，例如 `v0.1.0`。工作流将验证通过的同一份压缩包提交至 npm。预发布只执行验证。

1. 首次发布前，在 npm 创建短期 Granular Access Token。选择 `Read and write (stage only)`，范围限定为 `@leejkee`，保持 Bypass two-factor authentication 关闭。在仓库 Actions Secrets 中保存为 `NPM_TOKEN`。
2. 将工作流合入 `main` 后发布正式 GitHub Release。只要配置了 `NPM_TOKEN`，工作流就用 `npm stage publish` 暂存版本。用本地 npm 登录维护者账号，执行 `npm stage list`，核对 `npm stage view <stage-id>` 后执行 `npm stage approve <stage-id>` 并完成 2FA。批准后即可公开安装。[npm stage](https://docs.npmjs.com/cli/v11/commands/npm-stage/)
3. 若后续需要自动发布，在 npm 包的 Trusted Publishing 中选择 GitHub Actions，填写所有者 `leejkee`、仓库 `qq-bot`、工作流 `npm.yml`，环境名留空，允许 `npm publish`。移除 GitHub 的 `NPM_TOKEN` 并撤销临时令牌后，工作流将通过 OIDC 直接发布。新建的信任配置需在两天内完成首次验证发布，请在准备发布下一版本时配置。[npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)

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

发送 `/help` 查看帮助，发送 `/news` 查看资讯主题，带主题参数即可查询。例如 `/news steam` 查询 Steam 国区折扣。

在 QQ 开放平台的「高级设置 → 菜单与指令 → 群聊场景」添加 `/news` 和 `/help`。如果只订阅群内 @ 事件，手动查询时在命令前 @ 机器人，例如 `@机器人 /news science`。

主题来自启动时加载的 JSON。示例清单包含以下 5 个主题、12 个来源。查询合并同一主题下已启用来源的本地记录，按时间倒序返回近 7 天最多 5 条，文字由该主题的查询模板决定。首次采集完成前可能返回暂无新闻。

| 命令参数 | 来源 |
| --- | --- |
| `steam` | Steam 商店国区精选特惠，Bot 直接读取商店 JSON 并过滤过期优惠 |
| `ai` | OpenAI、Google DeepMind、Hugging Face、MIT Technology Review AI |
| `engineering` | IEEE Spectrum、MIT Engineering |
| `science` | ScienceDaily、Phys.org、Quanta Magazine |
| `medicine` | Medical Xpress、ScienceDaily Health |

菜单只显示至少有一个启用来源的主题。新增主题后，`/help` 和 `/news` 会使用 JSON 中的名称。

[QQ 开放平台指令配置](https://github.com/tencent-connect/bot-docs/blob/main/docs/README.md#912-指令配置)

## RSS 配置与定时群推送

RSS 默认关闭。**升级前依赖内置清单的部署，需要显式配置文件路径才能继续采集。**

1. 复制项目根目录的 [rss-sources.example.json](rss-sources.example.json) 为自己的 `rss-sources.json`。本地默认放在 `./config/`，标准 systemd 部署默认放在 `/etc/qq-bot/`。
2. 在实际使用的 `init.config` 中加入 `RSS_SOURCES_FILE=rss-sources.json`。开发环境编辑项目根目录的文件，标准生产部署编辑 `/opt/qq-bot/init.config`。相对路径从 `QQBOT_CONFIG_DIR` 解析，也可填写运行账号可读的绝对路径。
3. 按主题设置展示方式，再填写来源。只需群内查询时，保留示例中的空 `targetGroups`。需要主动推送时，填写群 Webhook 事件中的 `d.group_openid`，并确认机器人已获得群内主动发言权限。
4. 重启 Bot。用 `@机器人 /news` 检查菜单，用 `@机器人 /news ai` 查询指定主题。标准部署可用 `bash deploy/start.sh logs` 查看日志。`rss_collected` 表示来源采集成功。文件无法读取、JSON 或字段无效时，本次启动停用整个 RSS 模块，日志 `rss_config_failed` 包含文件路径和原因；群聊问答仍可使用。

所有启用的来源按北京时间（UTC+8）每天 00:00 和 12:00 采集并处理推送。启动或重启后等待下一个时间点，停机期间错过的批次不补跑。旧配置中的 `pollMinutes` 会被忽略。

**立即采集** 在生产服务器[启用本地采集接口](docs/deployment.md#64-手动采集-rss)后，部署账号可以执行以下命令。省略主题时采集全部启用主题。

```bash
bash deploy/start.sh collect
bash deploy/start.sh collect steam
```

命令复用运行中的配置和模型，返回各主题来源成功数、新增数及缓存数。手动采集不立即推送，正常投递留给定时任务。群内 `/news` 仍然只查缓存。

下面的清单以 OpenAI 为例。手动查询把配图放在对应标题和链接下方。填入实际群 OpenID 后，每轮向该群最多推送一条新闻，示例允许在同一条消息内显示最多三张图片。

```json
{
  "topics": [
    {
      "id": "ai",
      "llmSummary": true,
      "name": "AI 资讯",
      "query": { "template": "{index}. {title}\n{link}" },
      "push": { "template": "{title}\n来源：{source}\n{link}", "images": "all", "maxImages": 3 },
      "sources": [
        {
          "id": "ai-openai",
          "name": "OpenAI",
          "type": "feed",
          "url": "https://openai.com/news/rss.xml",
          "targetGroups": ["YOUR_GROUP_OPENID"],
          "pushLimit": 1
        }
      ]
    }
  ]
}
```

| 设置 | 用法 |
| --- | --- |
| 主题 `id`、`name`、`sources` | 命令参数、菜单显示名称、订阅源数组。主题 ID 和来源 ID 分别唯一，以小写字母或数字开头，可包含下划线和连字符，最多 64 个字符 |
| 主题 `llmSummary` | 设为 `true` 时在定时采集后批量生成中文标题，省略或设为 `false` 时使用原始标题 |
| 主题 `query.template` | 每条查询结果的纯文本格式。默认显示序号、来源、标题和原文链接 |
| 主题 `push.template` | 每条主动推送的纯文本格式。默认显示标题、摘要、来源和原文链接 |
| 主题 `push.images`、`push.maxImages` | `none` 仅发文字，`first` 发首图（默认），`all` 按提取顺序发图。图片上限默认 3，范围 0 至 10。无图时只发文字，原始图片 URL 始终保留 |
| 来源 `id`、`name`、`url`、`type` | 记录标识、显示名称、HTTP(S) 订阅地址、解析方式。`type` 默认 `feed`，自动识别 RSS 和 Atom。Steam 商店特惠 JSON 使用 `steam-specials` |
| 来源 `enabled` | 默认启用。设为 `false` 后停止采集、查询和推送该来源 |
| 来源 `targetGroups`、`pushLimit` | 目标群 OpenID 数组，省略或填 `[]` 表示仅采集。每轮每群最多尝试投递的条目数为 1 至 20，默认 3 |
| 来源 `allowPrivateOrigin` | 自建内网 RSSHub 时可设为 `true`，仅放行该来源的协议、主机和端口。默认关闭 |

**中文标题**  示例清单为 AI、工程技术、科学和医学开启了 `llmSummary`，Steam 折扣关闭。已有部署请在实际的 `rss-sources.json` 中逐个主题设置该字段，重启后下一轮采集生效。旧版来源数组默认不启用。

每个主题完成去重和容量裁剪后，每轮最多发起一次模型请求。仅提交缺少中文标题的条目编号和标题，标题为空时取 RSS 纯文本，单条最多 400 字符。使用现有 LLM 配置和独立提示词，关闭联网搜索和链接读取，不访问原文章或下载图片。无待处理内容时不调用模型。

中文标题保存在 `item.zhTitle`，原文和媒体信息不变。查询和推送模板的 `{title}` 在开启时优先使用中文标题，`{summary}` 仍为原始 RSS 摘要。模型失败时照常保存原文，后续采集只补处理池中尚未成功的条目。日志可查看 `rss_summarized` 和 `rss_summary_failed`。群内查询不会触发模型请求。

模板支持 `{title}`、`{summary}`（最多 350 字的纯文本）、`{source}`、`{author}`、`{publishedAt}`、`{link}`。查询模板还支持 `{index}`。JSON 字符串用 `\n` 换行。若一行的字段全部缺失，整行省略，例如没有作者时会省略 `作者：{author}`。整段为空时回退到条目标题。

要停用 RSS，可注释路径或使用 `{"topics":[]}`。旧版来源数组仍可显式加载，按 `category` 分组并以分类值作主题名，继续使用原有图片上限。迁移到新结构时保留来源 `id` 即可沿用已有采集记录和投递进度。已入队条目继续使用入队时的图片数量。

采集保留 HTML、纯文本、GUID、链接、作者、时间及媒体 URL。每个主题独立存储在 `QQBOT_DATA_DIR/rss/topic-<主题ID>.json`，生产默认目录为 `/var/lib/qq-bot/rss/`。同一主题的所有来源合计最多保留 **14 篇新闻**，按发布时间淘汰最旧的文章，缺少发布时间时采用采集时间。每天两轮采集，每轮新增一篇时约覆盖一周，多篇时覆盖时间会缩短。查询仍限制在近 7 天内。

同主题各来源并行下载，合并后统一保存。保留每个来源上次成功采集的条目标识，避免无日期的旧文章反复进入缓存。文章淘汰时一起移除其未完成的投递任务。首次读取时，若主题文件不存在，会从旧的 `source-<来源ID>.json` 加载记录和投递进度，下一轮采集写入主题文件。旧文件保留作备份，此后不再更新。

首次采集也会投递已有条目，每轮按上限发送。新增目标群从后续采集到的新条目开始接收。定时推送和群内查询共享这些采集记录。

新闻查询和主动推送使用 [QQ 原生 Markdown](https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/type/markdown.html)。每次查询将最多 5 篇新闻合并成一条消息，每篇选取一张未重复的配图，放在对应文字和原文链接下方。主动推送每篇一条消息，按 `push.images` 和 `push.maxImages` 嵌入图片。无图也使用 Markdown。新闻格式独立于聊天问答的 `QQBOT_REPLY_FORMAT`。

QQ 平台直接转存图片，机器人不下载或上传新闻图片。仅嵌入 HTTPS 图片，跳过已知内网地址和可信私有源的同源图片。优先使用 RSS 标注的图片宽高，缺失时按 640 × 360 显示。含图时开启 `force_verify_image_resource`。明确返回转存失败或图片超限时，去掉图片重发 Markdown。明确拒绝 Markdown 格式或权限时，用原始文字和链接降级。限流、审核、超时等情况不立即换格式重发。未确认成功的主动推送仍按下轮任务重试，升级前已发过正文的记录不会重复发送正文或补发旧图片。

日志事件包括 `rss_collected`、`rss_collect_failed`、`rss_pushed`、`rss_push_failed` 和 `rss_markdown_fallback`。启用定时推送前，请先用测试群确认主动发言和图片上传可用。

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

在 `init.config` 中设置以下整数，重启进程生效。

| 参数 | 默认值 | 作用 |
| --- | --- | --- |
| `CONTEXT_MAX_MESSAGES` | 10 | 候选历史条数，上限 2000 |
| `CONTEXT_WINDOW_MINUTES` | 5 | 从触发时间回看的分钟数，上限 1440 |
| `CONTEXT_HISTORY_TOKENS` | 1500 | 历史预算，上限 100000。按历史文本的 UTF-8 字节数估算，长记录可截短 |
| `GROUP_STORE_MAX_MESSAGES` | 200 | 每群缓存条数，上限 2000 |
| `GROUP_STORE_TTL_MINUTES` | 60 | 从接收时算起的缓存有效分钟数，上限 1440 |
| `GROUP_STORE_RETAIN_MESSAGES` | 3 | 每群超过有效期仍保留的最近消息数，按接收顺序计算。设为 0 时全部按有效期过期，上限为每群缓存条数。仅影响缓存，模型上下文仍受自身窗口限制 |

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
