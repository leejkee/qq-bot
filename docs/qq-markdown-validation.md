# QQ Markdown 客户端验收

群问答默认使用原生 Markdown。将 `init.config` 中的 `QQBOT_REPLY_FORMAT` 改为 `text` 并重启，可直接发送纯文本。配置关闭时使用原有系统提示词。

群 API 使用 `msg_type: 2` 和 `markdown.content`，处理提示和模型失败提示使用普通文本。原生 Markdown 无需提交模板 ID。应用能否发送原生 Markdown 需用 QQ 接口确认，`50056` 表示 QQ 拒绝发送原生内容。问答遇到明确的 Markdown 拒绝码 `50055`、`50056` 或 `50057` 时，用原消息 ID 和序号降级发送一次。审核、限流、网络超时、未知错误和服务器错误均交给现有的错误处理。原始回答在 QQ 确认发送后写入历史。

[QQ Markdown 规范](https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/type/markdown.html) · [QQ OpenAPI 错误码](https://github.com/tencent-connect/bot-docs/blob/main/docs/develop/api-v2/dev-prepare/error-trace/openapi.md)

## 发送固定样例

在已接入 QQ Webhook 的测试实例中使用 `pnpm probe`。该入口从项目目录的 `.env` 读取凭据。测试前确认该实例的 3000 端口空闲并与回调地址对应。在测试群分别 @ 机器人，并仅输入以下标记。

| 输入 | 预期 |
| --- | --- |
| `QQMD-0` | 发送最小原生 Markdown 示例，检查 QQ API 是否允许该应用发送原生内容。 |
| `QQMD-1` | 发送原生 Markdown 完整兼容性样例。 |
| `QQMD-2` | 以普通文本发送同一份兼容性样例，作为对照。 |
| `QQMD-3` | 单独发送 Markdown 超链接，以便区分原生 Markdown 与链接域名权限。 |

这四条在前台探针模式下只发送固定样例。以 `qq_markdown_probe_sent` 或 `qq_markdown_probe_failed` 判定发送结果。测试发送拒绝时保留原结果，便于判断该消息类型的服务端权限。记录返回的错误码和可用的 `trace_id`。若链接受平台限制，记录 API 拒绝，使用已获准的链接域名后复测。

## 渲染记录

Android QQ 版本：待填

Windows QQ 版本：待填

每格记录「正确渲染 / 部分渲染 / 显示源码 / 未送达」及实际显示差异。表格也可留存对应客户端截图。

| 测试内容 | Android Markdown | Android 文本 | Windows Markdown | Windows 文本 |
| --- | --- | --- | --- | --- |
| 一级及二级标题 | 待测 | 待测 | 待测 | 待测 |
| 加粗、斜体、删除线 | 待测 | 待测 | 待测 | 待测 |
| 列表、嵌套列表 | 待测 | 待测 | 待测 | 待测 |
| 多段落、块引用、分割线 | 待测 | 待测 | 待测 | 待测 |
| 超链接（Markdown 专项） | 待测 | / | 待测 | / |
| 行内代码 | 待测 | 待测 | 待测 | 待测 |
| 多行代码块 | 待测 | 待测 | 待测 | 待测 |
| 表格 | 待测 | 待测 | 待测 | 待测 |
| `$E=\frac{1}{2}CU^2$` | 待测 | 待测 | 待测 | 待测 |
| `$$\int_0^1 x^2\,dx$$` | 待测 | 待测 | 待测 | 待测 |
| `\(F=ma\)` | 待测 | 待测 | 待测 | 待测 |
| `\[\frac{di_L}{dt}=\frac{V_L}{L}\]` | 待测 | 待测 | 待测 | 待测 |

实际客户端验证前，问答提示词要求使用普通文本表达代码和公式。探针样例保留原始分隔符，以便准确比较各客户端。

最后退出探针模式，恢复原服务。向机器人连续提问并追问，确认群里只有一条实质回答，且追问能够使用上一轮内容。若应用被 QQ 明确拒绝发送 Markdown，检查一次 `qq_markdown_fallback` 后是否成功发送纯文本。
