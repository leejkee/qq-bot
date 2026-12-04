import assert from 'node:assert/strict';
import test from 'node:test';
import {buildContext} from '../src/context.ts';
import {readConfig} from '../src/config.ts';
import {createGroupBot} from '../src/groups.ts';
import {createGroupConversation} from '../src/conversation.ts';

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
