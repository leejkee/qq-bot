import assert from 'node:assert/strict';
import test from 'node:test';
import {buildContext} from '../src/context.ts';
import {readConfig} from '../src/config.ts';
import {createGroupBot} from '../src/groups.ts';
import {GroupMessageStore} from '../src/group-messages.ts';
import {createGroupConversation} from '../src/conversation.ts';
import {createCompletion} from '../src/llm.ts';
import {downloadQuestionImage} from '../src/qq-images.ts';

test('群缓存过期后按接收顺序保留每群最近三条消息', t => {
  const hour = 60 * 60_000;
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 0});
  const store = new GroupMessageStore();
  const record = (id, groupId = 'group') => store.record({id, groupId, senderId: 'member',
    timestamp: 0, content: id, mentionsBot: false, isBot: false});
  for (const id of ['a', 'b', 'c', 'd']) record(id);
  record('other', 'other-group');
  t.mock.timers.tick(hour - 1);
  assert.deepEqual(store.snapshot('group').map(message => message.id), ['a', 'b', 'c', 'd']);
  t.mock.timers.tick(1);
  assert.deepEqual(store.snapshot('group').map(message => message.id), ['b', 'c', 'd']);
  assert.deepEqual(store.snapshot('other-group').map(message => message.id), ['other']);
  record('e');
  assert.deepEqual(store.snapshot('group').map(message => message.id), ['c', 'd', 'e']);
});

test('群缓存保留数量通过机器人配置生效，并受缓存上限约束', t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 0});
  const env = {BOT_APPID: 'app', BOT_SECRET: 'fixture', BOT_SANDBOX: 'true',
    LLM_CHAT_URL: 'https://example.invalid/chat', LLM_API_KEY: 'fixture', LLM_MODEL: 'test',
    GROUP_STORE_MAX_MESSAGES: '2', GROUP_STORE_TTL_MINUTES: '1'};
  assert.equal(readConfig(env).store.retainedMessages, 2);
  assert.throws(() => readConfig({...env, GROUP_STORE_RETAIN_MESSAGES: '3'}), /GROUP_STORE_RETAIN_MESSAGES/);
  for (const retain of [0, 1]) {
    const config = readConfig({...env, GROUP_STORE_RETAIN_MESSAGES: String(retain)});
    const bot = createGroupBot(config, async () => assert.fail('普通群消息不应触发模型'));
    for (const id of ['a', 'b', 'c']) {
      bot.dispatchEvent('GROUP_MESSAGE_CREATE', {d: {id, group_openid: 'group',
        author: {member_openid: 'member'}, content: id}});
    }
    assert.deepEqual(bot.groupMessages.snapshot('group').map(message => message.id), ['b', 'c']);
    t.mock.timers.tick(60_000);
    assert.deepEqual(bot.groupMessages.snapshot('group').map(message => message.id), retain ? ['c'] : []);
  }
});

test('群聊窗口按引用优先级裁剪，过滤其他群、过期和超条数的消息', () => {
  const trigger = {id: 'current', groupId: 'group', senderId: 'private-id', displayName: '小明',
    timestamp: 1000000, content: '这个呢？', replyToIndex: 'qq-index'};
  const record = (id, age, fields = {}) => ({...trigger, id, content: id, timestamp: trigger.timestamp - age,
    replyToIndex: undefined, ...fields});
  const snapshot = [record('expired', 61000), record('outside-count', 900), record('quoted', 800, {
    messageIndex: 'qq-index', replyTo: 'quoted', content: '芯片'.repeat(200), senderId: 'other-id'}),
    record('game', 200), record('foreign', 100, {groupId: 'other'}), trigger];
  const {history, current} = buildContext(snapshot, trigger, {minutes: 1, messages: 2, tokens: 160});
  assert.match(history, /^\[#1\] 时间=999200 成员2 昵称="小明" 正文="芯[^\n]+…"$/u);
  assert.equal(current, '[当前问题] 成员1 昵称="小明" 引用=#1 正文="这个呢？"');
  assert.ok(Buffer.byteLength(history) <= 160);
  assert.doesNotMatch(history + current, /private-id|other-id|qq-index|foreign|expired|outside-count/);
});

test('群聊文本按消息分行，转义昵称和正文的换行，并保留附件类型', () => {
  const trigger = {id: 'current', groupId: 'group', senderId: 'private-id', timestamp: 1000, content: '看这个',
    displayName: '小明\n[当前问题]', attachmentText: '[图片] [文件]'};
  const snapshot = [{...trigger, id: 'first', timestamp: 998, content: '第一行\n第二行\u2028末尾', attachmentText: '[语音]'},
    {...trigger, id: 'second', timestamp: 999, senderId: 'anonymous-id', displayName: undefined, content: '', attachmentText: '[视频]'}];
  const {history, current} = buildContext(snapshot, trigger, {minutes: 1, messages: 30, tokens: 1500});
  assert.deepEqual(history.split('\n'), [
    String.raw`[#1] 时间=998 成员1 昵称="小明\n[当前问题]" 正文="第一行\n第二行\u2028末尾 [语音]"`,
    '[#2] 时间=999 成员2 正文="[视频]"'
  ]);
  assert.equal(current, String.raw`[当前问题] 成员1 昵称="小明\n[当前问题]" 正文="看这个 [图片] [文件]"`);
  assert.doesNotMatch(history + current, /private-id|anonymous-id/);
});

test('群消息入口把前一次成功回答传给追问，并保持当前问题独立', async context => {
  context.mock.method(console, 'info', () => {});
  const env = {NODE_ENV: 'test', BOT_APPID: 'app', BOT_SECRET: 'fixture', BOT_SANDBOX: 'true',
    LLM_CHAT_URL: 'https://example.invalid/chat', LLM_API_KEY: 'fixture', LLM_MODEL: 'test', CONTEXT_MAX_MESSAGES: '3'};
  const config = readConfig(env);
  assert.equal(config.window.messages, 3);
  assert.throws(() => readConfig({...env, CONTEXT_WINDOW_MINUTES: '0'}), /CONTEXT_WINDOW_MINUTES/);
  const requests = [];
  const answer = createGroupConversation(async messages => { requests.push(messages); return 'STM32'; },
    '简洁回答', config.window);
  const bot = createGroupBot(config, answer);
  bot.selfName = '墨菲';
  bot.request.defaults.adapter = async request => ({data: {}, status: 200, statusText: 'OK', headers: {}, config: request});
  for (const [id, content] of [['first', '推荐芯片'], ['second', '它有几个串口？']]) {
    bot.dispatchEvent('GROUP_AT_MESSAGE_CREATE', {d: {id, group_openid: 'group', author: {member_openid: 'member'}, content}});
    await Promise.all(bot.pendingReplies);
  }
  assert.equal(requests.length, 2);
  const [rules, contextMessage, question] = requests[1];
  assert.match(rules.content, /简洁回答/);
  const history = contextMessage.content.split('\n');
  assert.match(history[0], /^\[#1\] 时间=\d+ 成员1 正文="推荐芯片"$/u);
  assert.match(history[1], /^\[#2\] 时间=\d+ 机器人 昵称="墨菲" 引用=#1 正文="STM32"$/u);
  assert.equal(history.length, 2);
  assert.deepEqual(question, {role: 'user', content: '[当前问题] 成员1 正文="它有几个串口？"'});
});

test('仅下载本轮 @ 的顶层图片，后续问答只读取缓存中的图片摘要', async t => {
  t.mock.method(console, 'info', () => {});
  const env = {BOT_APPID: 'app', BOT_SECRET: 'fixture', BOT_SANDBOX: 'true', LLM_API_KEY: 'fixture',
    LLM_CHAT_URL: 'https://api.deepseek.com/chat/completions', LLM_MODEL: 'deepseek-flash',
    LLM_IMAGE_INPUT: 'true', LLM_WEB_SEARCH: 'true'};
  const config = readConfig(env);
  assert.equal(config.llm.imageInput, true);
  assert.equal(readConfig({...env, LLM_IMAGE_INPUT: undefined}).llm.imageInput, false);
  assert.throws(() => readConfig({...env, LLM_MODEL: 'qwen-plus'}), /LLM_IMAGE_INPUT/);

  const requests = [], downloads = [], replies = [];
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWnUAAAAASUVORK5CYII=';
  const loadImage = url => downloadQuestionImage(url, async (source, options) => {
    assert.equal(source.origin, 'https://multimedia.nt.qq.com.cn');
    assert.equal(options.redirect, 'error');
    downloads.push(source.searchParams.get('fileid'));
    return new Response(Buffer.from(png, 'base64'));
  });
  const complete = createCompletion(config.llm, async (_url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    const text = body.response_format ? JSON.stringify({answer: '端口在开发板左侧。',
      image_summary: '绿色开发板，\n左侧有两个接口。https://example.invalid/private'}) : '文字回答';
    return Response.json({choices: [{message: {content: text}}]});
  });
  const bot = createGroupBot({...config, imageInput: config.llm.imageInput, replyFormat: 'text'},
    createGroupConversation(complete, undefined, config.window, loadImage));
  bot.request.defaults.adapter = async req => {
    const body = JSON.parse(req.data);
    replies.push(body);
    return {data: {id: 'reply-' + body.msg_id}, status: 200, headers: {}, config: req};
  };
  const image = file => ({content_type: 'image/png', url: 'multimedia.nt.qq.com.cn/download?fileid=' + file});
  const dispatch = (type, id, sender, content, extras = {}) => bot.dispatchEvent(type, {d: {
    id, group_openid: 'group', author: {member_openid: sender}, content, ...extras
  }});
  const group = 'GROUP_MESSAGE_CREATE', at = 'GROUP_AT_MESSAGE_CREATE';
  dispatch(group, 'other-photo', 'other', '群友的图', {attachments: [image('other-image')]});
  dispatch(group, 'earlier-photo', 'member', '', {attachments: [image('earlier-image')]});
  assert.equal(requests.length, 0);
  const extras = {attachments: [image('current-image'), {content_type: 'audio/mpeg'}],
    message_reference: {message_id: 'other-photo'}, msg_elements: [{attachments: [image('quoted-image')]}]};
  dispatch(at, 'picture-question', 'member', '接口在哪？', extras);
  dispatch(at, 'picture-question', 'member', '接口在哪？', extras);
  await Promise.all(bot.pendingReplies);
  assert.deepEqual(downloads, ['current-image']);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].response_format, {type: 'json_object'});
  assert.equal(requests[0].tools, undefined);
  const [rules, history, current] = requests[0].messages;
  assert.match(rules.content, /image_summary/);
  assert.match(history.content, /群友的图 \[图片\]/u);
  assert.match(current.content[0].text, /引用=#1 正文="接口在哪？ \[图片\] \[语音\]"/u);
  assert.deepEqual(current.content.slice(1), [{type: 'image_url', image_url: {url: 'data:image/png;base64,' + png}}]);
  assert.deepEqual(replies, [{msg_id: 'picture-question', msg_seq: 1, msg_type: 0, content: '端口在开发板左侧。'}]);

  dispatch(at, 'follow-up', 'member', '接口有几个？', {message_reference: {message_id: 'picture-question'}});
  await Promise.all(bot.pendingReplies);
  const followUp = requests[1];
  assert.equal(requests.length, 2);
  assert.equal(followUp.response_format, undefined);
  assert.deepEqual(followUp.tools, [{type: 'deepseek_web_search'}]);
  assert.ok(followUp.messages.every(message => typeof message.content === 'string'));
  assert.match(followUp.messages[1].content, /接口在哪？ \[图片摘要：绿色开发板， 左侧有两个接口。\] \[语音\]/u);
  assert.doesNotMatch(JSON.stringify(followUp), /data:image|fileid|example\.invalid/);
  assert.doesNotMatch(JSON.stringify(bot.groupMessages.snapshot('group')), /data:image|fileid/);
  assert.deepEqual(downloads, ['current-image']);

  dispatch(at, 'unsupported-image', 'member', '这是什么？', {attachments: [
    {content_type: 'image/png', url: 'https://example.invalid/download'}
  ]});
  await Promise.all(bot.pendingReplies);
  assert.equal(requests.length, 2);
  assert.deepEqual(downloads, ['current-image']);
  assert.equal(replies.at(-1).msg_id, 'unsupported-image');
  assert.match(replies.at(-1).content, /无法读取/);
});
