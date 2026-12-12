import { Bot, ReceiverMode, type DataPacket, type GroupMessageEvent } from 'qq-official-bot';
import type { Config } from './config.js';
import type { GroupConversation } from './conversation.js';
import { GroupMessageStore, type GroupSnapshot } from './group-messages.js';
import { GroupReplyQueue } from './group-reply-queue.js';
import {sendRssImage} from './qq-rss-push.js';
import {readNews} from './rss/news.js';
import { readQuestionImageUrls } from './qq-images.js';
import { groupReplyBody, isMarkdownRejection, MarkdownRejected, markdownToText, type ReplyFormat } from './qq-reply-format.js';
import { markdownBasicProbe, markdownLinkProbe, markdownProbe } from './qq-markdown-probe.js';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';

type GroupCommand = {kind: 'help'} | {kind: 'news'; topic: string};
type GroupQuestionEvent = GroupMessageEvent & {command?: GroupCommand; questionImages?: readonly string[] | null};


function readIsYou(mention: unknown): boolean | null {
  if (mention && typeof mention === 'object' && 'is_you' in mention && typeof mention.is_you === 'boolean') {
    return mention.is_you;
  }
  return null;
}

function readAttachmentPlaceholder(attachment: unknown) {
  if (attachment && typeof attachment === 'object') {
    if ('content_type' in attachment && typeof attachment.content_type === 'string') {
      const kind = attachment.content_type.toLowerCase().split('/')[0];
      if (kind === 'image') return '[图片]';
      if (kind === 'video') return '[视频]';
      if (kind === 'audio') return '[语音]';
      if (kind === 'application' || kind === 'text') return '[文件]';
    }
    if ('filename' in attachment && typeof attachment.filename === 'string') return '[文件]';
  }
  return '[附件]';
}

export class GroupBot extends Bot<ReceiverMode.WEBHOOK> {
  private probeKey?: Buffer;
  selfName?: string;
  imageInput = false;
  enableEventProbe() {
    this.probeKey = randomBytes(32);
  }
  readonly pendingReplies = new Set<Promise<void>>();
  constructor(options: ConstructorParameters<typeof Bot<ReceiverMode.WEBHOOK>>[0], readonly groupMessages = new GroupMessageStore()) {
    super(options);
  }
  async postGroupMessage(groupId: string, body: object, signal?: AbortSignal) {
    const response = await this.request.post(`/v2/groups/${encodeURIComponent(groupId)}/messages`, body, {signal});
    // The SDK resolves some error responses as a bare payload.
    const code = response.data?.code ?? (response.status === undefined ? (response as {code?: unknown}).code : undefined);
    if (typeof code === 'number' && code !== 0) throw new Error(`QQ reply failed with code(${code})`);
    return response;
  }
  override dispatchEvent(type: string, packet: DataPacket) {
    // SDK 1.2.3 maps both GROUP_MESSAGE_CREATE and GROUP_AT_MESSAGE_CREATE to message.group.
    const data = packet.d;
    if (!data || (type !== 'GROUP_MESSAGE_CREATE' && type !== 'GROUP_AT_MESSAGE_CREATE')) return;
    const mentions: unknown[] = Array.isArray(data.mentions) ? data.mentions : [];
    if (this.probeKey) {
      const group = data.group_openid || data.group_id;
      const messageTag = typeof group === 'string' && typeof data.id === 'string'
        ? createHmac('sha256', this.probeKey).update(JSON.stringify([group, data.id])).digest('hex').slice(0, 24)
        : undefined;
      const mentionsSelf = mentions.some(value => {
        if (!value || typeof value !== 'object' || !('id' in value)) return false;
        return Boolean(value.id && (value.id === this.self_id || value.id === this.config.appid));
      });
      console.info(JSON.stringify({
        stage: 'qq_group_event_probe', event_type: type, message_tag: messageTag,
        has_mentions: Array.isArray(data.mentions), mention_count: mentions.length, mentions_self_by_id: mentionsSelf,
        mention_is_you: mentions.map(readIsYou),
        has_reference: Boolean(data.message_reference), has_scene_ext: Array.isArray(data.message_scene?.ext),
        has_elements: Array.isArray(data.msg_elements), has_attachments: Boolean(data.attachments?.length)
      }));
    }
    const mentionsBot = type === 'GROUP_AT_MESSAGE_CREATE' || mentions.some(mention => readIsYou(mention) === true);
    const author = data.author;
    if (!author || author.bot || [author.id, author.member_openid].some(id => id && (id === this.self_id || id === this.config.appid))) return;
    const group = data.group_openid || data.group_id;
    if (typeof group !== 'string' || !group || typeof data.id !== 'string' || !data.id) return;
    const senderId = author.member_openid || author.id;
    if (typeof senderId !== 'string' || !senderId) return;
    const rawContent = typeof data.content === 'string' ? data.content.trim() : '';
    const content = rawContent.replace(/<@!?[^<>\s]+>/g, '').trim();
    const commandText = mentionsBot ? content : rawContent;
    let command: GroupCommand | undefined;
    if (commandText === '/help') {
      command = {kind: 'help'};
    } else if (/^\/news(?:\s|$)/.test(commandText)) {
      command = {kind: 'news', topic: commandText.slice('/news'.length).trim().toLowerCase()};
    }
    if (command) {
      super.dispatchEvent(type, {...packet, d: {
        id: data.id, group_id: group, content, author, timestamp: data.timestamp, mentions: [], command
      }});
      return;
    }
    const attachments: unknown[] = Array.isArray(data.attachments) ? data.attachments : [];
    const attachmentText = [...attachments.map(readAttachmentPlaceholder), ...(data.ark_data ? ['[卡片]'] : [])].join(' ');
    if (!content && !attachmentText) return;

    const sceneExtensions: unknown[] = Array.isArray(data.message_scene?.ext) ? data.message_scene.ext : [];
    const messageIndex = sceneExtensions.find((entry): entry is string =>
      typeof entry === 'string' && entry.startsWith('msg_idx='));
    const replyToIndex = sceneExtensions.find((entry): entry is string =>
      typeof entry === 'string' && entry.startsWith('ref_msg_idx='));
    const replyTo = data.message_reference?.message_id;
    const timestamp = typeof data.timestamp === 'string' ? Date.parse(data.timestamp) : NaN;
    this.groupMessages.record({
      id: data.id, groupId: group, senderId,
      displayName: typeof author.username === 'string' ? author.username.trim().slice(0, 64) || undefined : undefined,
      timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
      content, attachmentText: attachmentText || undefined, messageIndex: messageIndex?.slice('msg_idx='.length) || undefined,
      replyTo: typeof replyTo === 'string' && replyTo ? replyTo : undefined,
      replyToIndex: replyToIndex?.slice('ref_msg_idx='.length) || undefined,
      mentionsBot, isBot: false
    });
    if (!mentionsBot || !content) return;
    if (attachmentText && !content.replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\s\u200D\uFE0F]/gu, '')) return;
    const questionImages = this.imageInput ? readQuestionImageUrls(attachments) : undefined;
    // Keep the existing text parser for the current question.
    super.dispatchEvent(type, {...packet, d: {
      id: data.id, group_id: group, content, author, timestamp: data.timestamp, mentions: [], questionImages
    }});
  }
}

function replyErrorCode(error: unknown) {
  if (error instanceof MarkdownRejected) return error.code;
  const code = error instanceof Error && error.message.match(/failed with code\((\d+)\)/);
  return code ? Number(code[1]) : undefined;
}

export function createGroupBot(
  config: Pick<Config, 'appid' | 'secret' | 'sandbox'> & Partial<Pick<Config, 'replyFormat' | 'rssSources' | 'dataDir'>> & {store?: Config['store']; eventProbe?: boolean; consoleProbe?: boolean; imageInput?: boolean},
  answer: GroupConversation
) {
  const sources = (config.rssSources ?? []).filter(source => source.enabled);
  const topics = new Map(sources.map(source => [source.category.toLowerCase(), source.topicName]));
  const newsTopics = [...topics].map(([id, name]) => `/news ${id} — ${name}`);
  if (!newsTopics.length) newsTopics.push('暂无启用的资讯主题。');
  const bot = new GroupBot({
    appid: config.appid, secret: config.secret, sandbox: config.sandbox, removeAt: true,
    intents: ['GROUP_AND_C2C_EVENT'], mode: ReceiverMode.WEBHOOK, port: 3000, path: '/qq/callback',
    logLevel: 'off'
  }, new GroupMessageStore(config.store?.messages, config.store && config.store.minutes * 60_000,
    config.store?.retainedMessages));
  bot.imageInput = config.imageInput ?? false;
  if (config.eventProbe || config.consoleProbe) bot.enableEventProbe();
  if (config.consoleProbe) {
    bot.receiver.on('packet', (packet: DataPacket) => {
      const data = packet.d;
      const content = typeof data?.content === 'string' ? data.content : '';
      // Only echo deliberate test markers. Other chat text may contain credentials.
      const marker = content.replace(/<@!?[^<>\s]+>/g, '').trim();
      console.info(JSON.stringify({
        timestamp: new Date().toISOString(), stage: 'qq_inbound_event',
        event_type: packet.t, content_bytes: Buffer.byteLength(content),
        test_message: /^M0-[0-9]{1,4}$/.test(marker) ? marker : undefined,
        attachment_count: Array.isArray(data?.attachments) ? data.attachments.length : 0
      }));
    });
  }
  bot.request.interceptors.request.use(request => {
    if (request.method !== 'post' || !/^\/v2\/groups\/[^/]+\/messages$/.test(request.url ?? '')) {
      return request;
    }
    // SDK 1.2.3 omits the required msg_type field for plain text replies.
    if (typeof request.data?.content === 'string' && request.data.msg_type === undefined) {
      request.data.msg_type = 0;
    }
    const msgType = request.data?.msg_type;
    const transforms = [request.transformResponse ?? []].flat();
    request.transformResponse = [...transforms, (data, headers, status) => {
      // The SDK response interceptor drops HTTP status and headers when throwing.
      if ((status ?? 0) >= 400 || (typeof data?.code === 'number' && data.code !== 0)) {
        const trace = headers.get('x-tps-trace-id');
        const message = typeof data?.message === 'string' ? data.message : '';
        const hints = [
          [/白名单|whitelist|allowlist/i, 'ip_allowlist'],
          [/沙箱|sandbox/i, 'sandbox'],
          [/审核|敏感|risk control|moderation/i, 'moderation'],
          [/权限|permission/i, 'permission'],
          [/msg_id|event_id|msg_seq/i, 'reply_reference']
        ] as const;
        console.info(JSON.stringify({
          timestamp: new Date().toISOString(),
          stage: 'qq_reply_api_error', http_status: status,
          qq_code: typeof data?.code === 'number' ? data.code : undefined,
          trace_id: typeof trace === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(trace) ? trace : undefined,
          hint: hints.find(([pattern]) => pattern.test(message))?.[1],
          sandbox: config.sandbox
        }));
      }
      if (isMarkdownRejection(msgType, status, data?.code)) throw new MarkdownRejected(data.code);
      return data;
    }];
    return request;
  });
  const queue = new GroupReplyQueue();
  async function handleMessage(event: GroupQuestionEvent, question: string, snapshot: GroupSnapshot) {
    const started = Date.now();
    const requestId = randomUUID();
    const logStage = (stage: string, since: number, details: Record<string, unknown> = {}) => {
      console.info(JSON.stringify({
        timestamp: new Date().toISOString(), stage, request_id: requestId,
        elapsed_ms: Date.now() - since, ...details
      }));
    };
    const reply = async (content: string, sequence: number, format: ReplyFormat = 'text') => {
      const body = groupReplyBody(content, format, event.message_id, sequence);
      logStage('qq_reply_sending', started, {
        msg_type: body.msg_type, msg_seq: body.msg_seq, has_msg_id: Boolean(body.msg_id),
        content_bytes: Buffer.byteLength(content), has_newlines: /[\r\n]/.test(content),
        has_mention_markup: /<qqbot-at-|<@/i.test(content)
      });
      return bot.postGroupMessage(event.group_id, body);
    };
    const replyFormatted = async (text: string, sequence: number, format: ReplyFormat, since: number) => {
      try {
        return await reply(format === 'text' ? markdownToText(text) : text, sequence, format);
      } catch (error) {
        if (format !== 'markdown' || !(error instanceof MarkdownRejected)) throw error;
        logStage('qq_markdown_fallback', since, {qq_code: error.code});
        return reply(markdownToText(text), sequence);
      }
    };
    if (event.command?.kind === 'help') {
      const commands = ['命令使用帮助', '/help — 查看命令帮助', '/news — 列出资讯主题'];
      try {
        await reply([...commands, '', ...newsTopics].join('\n'), 1);
        logStage('qq_help_replied', started);
      } catch (error) {
        logStage('qq_help_reply_failed', started, {qq_code: replyErrorCode(error)});
      }
      return;
    }
    if (event.command?.kind === 'news') {
      const {topic} = event.command;
      try {
        if (!topics.has(topic)) {
          const heading = topic ? '未知资讯主题，请从以下命令中选择' : '资讯主题';
          await reply([heading, ...newsTopics].join('\n'), 1);
          return;
        }
        logStage('qq_news_requested', started, {topic});
        const result = await readNews(topic, config.rssSources ?? [], config.dataDir ?? './data');
        if (result.kind === 'ok') {
          await reply([result.heading, ...result.articles.map(article => article.text)].join('\n\n'), 1);
          // Reserve the first reply for text, then send at most four images in article order.
          const seen = new Set<string>();
          const signal = AbortSignal.timeout(30_000);
          images: for (const article of result.articles) {
            for (const url of article.imageUrls) {
              if (signal.aborted || seen.size >= 4) break images;
              if (!url || seen.has(url)) continue;
              seen.add(url);
              const sequence = seen.size + 1;
              try {
                await sendRssImage(bot, event.group_id, {url, trustedOrigin: article.trustedOrigin}, signal,
                  {msg_id: event.message_id, msg_seq: sequence});
              } catch (error) {
                logStage('qq_news_image_failed', started, {topic, msg_seq: sequence, qq_code: replyErrorCode(error)});
              }
            }
          }
        } else {
          await reply(result.kind === 'empty' ? '该主题近 7 天暂无已采集的新闻。'
            : '暂时无法读取本地 RSS 记录，请稍后再试。', 1);
        }
        logStage('qq_news_replied', started, {source: 'rss', topic, result: result.kind});
      } catch (error) {
        logStage('qq_news_reply_failed', started, {qq_code: replyErrorCode(error)});
      }
      return;
    }
    logStage('group_at_received', started, {question_bytes: Buffer.byteLength(question)});
    if (config.consoleProbe && /^QQMD-[0-3]$/.test(question)) {
      const format = question === 'QQMD-2' ? 'text' : 'markdown';
      const fixture = question === 'QQMD-0' ? markdownBasicProbe : question === 'QQMD-3' ? markdownLinkProbe : markdownProbe;
      try {
        await reply(fixture, 1, format);
        logStage('qq_markdown_probe_sent', started, {test_message: question, format});
      } catch (error) {
        logStage('qq_markdown_probe_failed', started, {
          test_message: question, format, qq_code: replyErrorCode(error)
        });
      }
      return;
    }
    const modelStarted = Date.now();
    let text: string;
    const trigger = snapshot.find(message => message.id === event.message_id);
    const result = await answer(question, snapshot, trigger, event.questionImages);
    if (result.ok) {
      text = result.text;
      if (trigger && event.questionImages?.length && result.imageSummary) {
        bot.groupMessages.recordImageSummary(trigger, result.imageSummary);
      }
      logStage('model_answered', modelStarted);
    } else {
      logStage('model_failed', modelStarted, {
        reason: result.reason, status: result.status
      });
      text = result.reason === 'image_unavailable'
        ? '暂时无法读取这条消息里的图片。请重新发送，或把图里的关键信息打成文字。'
        : '暂时无法回答，请稍后重新 @ 我。';
    }
    const sending = Date.now();
    try {
      const receipt = result.ok
        ? await replyFormatted(text, 1, config.replyFormat ?? 'markdown', sending)
        : await reply(text, 1);
      const id = typeof receipt.data?.id === 'string' && receipt.data.id ? receipt.data.id : undefined;
      if (result.ok) {
        bot.groupMessages.record({
          id: id ?? 'local:' + randomUUID(), groupId: event.group_id,
          senderId: bot.self_id || config.appid, displayName: bot.selfName, timestamp: Date.now(), content: text,
          replyTo: event.message_id, mentionsBot: false, isBot: true
        });
      }
      if (config.eventProbe || config.consoleProbe) logStage('qq_reply_receipt_probe', sending, {
        has_message_id: Boolean(id)
      });
      logStage('qq_replied', sending);
    } catch (error) {
      logStage('qq_reply_failed', sending, {qq_code: replyErrorCode(error)});
    }
  }
  bot.on('message.group', (event: GroupQuestionEvent) => {
    const segments = Array.isArray(event.message) ? event.message : [event.message];
    const question = segments.map(s => typeof s === 'object' && s.type === 'text' ? s.data.text : '').join('').trim();
    if (!question || bot.groupMessages.hasTriggered(event.group_id, event.message_id)) return;
    const snapshot = event.command ? [] : bot.groupMessages.snapshot(event.group_id);
    const reply = queue.enqueue(event.group_id, () => handleMessage(event, question, snapshot));
    if (!reply) {
      console.info(JSON.stringify({timestamp: new Date().toISOString(), stage: 'qq_reply_queue_full'}));
      return;
    }
    bot.groupMessages.markTriggered(event.group_id, event.message_id);
    bot.pendingReplies.add(reply);
    void reply.catch(() => {
      console.info(JSON.stringify({timestamp: new Date().toISOString(), stage: 'qq_reply_job_failed'}));
    }).finally(() => {
      bot.pendingReplies.delete(reply);
    });
  });
  return bot;
}
