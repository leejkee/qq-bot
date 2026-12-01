# QQ 群单轮问答机器人

群成员用 QQ 客户端真正 @ 机器人并输入文字，机器人调用一次模型，把纯文本答案回复到原群的原消息。每条请求携带当前问题和可选的系统提示词。同群、同消息 ID 在一个进程内去重 10 分钟，重启后清空。模型失败会回复一次简短提示，QQ 发送失败只记录阶段。服务独立运行，无需启动 newsbrief。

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

## 在 QQ 群按需取新闻

先在同一台服务器启动 `newsbrief serve 8080`，确认已有发布的主题和成稿。用 `curl http://127.0.0.1:8080/v1/topics` 查主题 ID，再将以下配置写到 QQ Bot 的 `init.config` 并重启机器人。

```dotenv
NEWSBRIEF_TOPIC_ID=填入新闻服务返回的主题ID
NEWSBRIEF_COMMAND=news
NEWSBRIEF_BASE_URL=http://127.0.0.1:8080
```

在 QQ 开放平台的「功能配置 → 指令配置」添加群聊命令，命令名与 `NEWSBRIEF_COMMAND` 一致。例如申请 `news`，群内使用 `/news`。若选择 `新闻`，配置同名并用 `/新闻`。机器人可处理由平台投递的精确命令文本，包括群 @ 事件，以及已启用全量群事件时单独发送的命令。实际指令面板的投递形式以真群测试为准。

命令只读取指定主题的最新一期，使用当前群消息做被动回复。优先使用现有 Markdown 设置，明确被 QQ 拒绝该格式时沿用纯文本降级。较长简报最多发四段。调用超时、没有成稿和主题不存在时回复相应提示。新闻取稿不调用问答模型或触发新闻采集。若 QQ 拒绝包含来源链接的消息，请检查开放平台的「消息 URL 配置」是否允许该来源域名。

测试时先确认 `GET /v1/topics/{id}/issues/latest` 返回成稿，再用指令面板发一次。日志中的 `qq_news_requested` 表示识别到命令，`qq_news_replied` 表示 QQ 接受了回复。省略 `NEWSBRIEF_TOPIC_ID` 时该功能关闭。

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

每次群内 @ 使用触发时的群消息快照。历史按引用链、提问者近期发言及机器人对该用户的回答、其他近期消息的顺序选取，再按时间提交。昵称附带本次上下文内的编号。当前问题和本轮图片单独传入。

在 `init.config` 中设置以下正整数，重启进程生效。

| 参数 | 默认值 | 作用 |
| --- | --- | --- |
| `CONTEXT_MAX_MESSAGES` | 30 | 候选历史条数，上限 2000 |
| `CONTEXT_WINDOW_MINUTES` | 10 | 从触发时间回看的分钟数，上限 1440 |
| `CONTEXT_HISTORY_TOKENS` | 1500 | 历史预算，上限 100000。按序列化记录的 UTF-8 字节数保守估算，长记录可截短 |
| `GROUP_STORE_MAX_MESSAGES` | 200 | 每群缓存条数，上限 2000 |
| `GROUP_STORE_TTL_MINUTES` | 60 | 从接收时算起的缓存有效分钟数，上限 1440 |

## DeepSeek 图片输入

告知群成员图片会发送给 DeepSeek 后，可在使用官方 Chat Completions 和 `LLM_MODEL=deepseek-flash` 的实例上设置 `LLM_IMAGE_INPUT=true`。默认关闭，纯文字问答保持原样。

仅处理与有效正文出现在同一条 `@` 回调中的顶层图片附件。单独发送的图片只在群历史留下占位，不触发问答，也不按时间与后续提问拼接。引用图片暂不发送给模型。

每轮最多 3 张、每张 4 MiB；仅从 QQ 的 `multimedia.nt.qq.com.cn/download` 读取，拒绝重定向和无法识别的格式。以 Base64 将图片与正文一并发给 DeepSeek，不转发 QQ 下载链接，不保存图片，不为带图请求启用内置联网工具。读取失败时请用户重发或转述，不静默切成无图回答。[DeepSeek Vision 文档](https://api-docs.deepseek.com/guides/vision/)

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
