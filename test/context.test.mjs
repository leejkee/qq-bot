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
  const result = JSON.parse(buildContext(snapshot, trigger, {minutes: 1, messages: 2, tokens: 160}));
  assert.equal(result.history.length, 1);
  assert.equal(result.replyTo, result.history[0].id);
  assert.match(result.history[0].text, /^芯.*…$/);
  assert.notEqual(result.currentSpeaker, result.history[0].speaker);
  assert.ok(Buffer.byteLength(JSON.stringify(result.history)) <= 160);
  assert.doesNotMatch(JSON.stringify(result), /private-id|other-id|qq-index|foreign|expired|outside-count|这个呢/);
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
    '简洁回答', undefined, config.window);
  const bot = createGroupBot(config, answer);
  bot.request.defaults.adapter = async request => ({data: {}, status: 200, statusText: 'OK', headers: {}, config: request});
  for (const [id, content] of [['first', '推荐芯片'], ['second', '它有几个串口？']]) {
    bot.dispatchEvent('GROUP_AT_MESSAGE_CREATE', {d: {id, group_openid: 'group', author: {member_openid: 'member'}, content}});
    await Promise.all(bot.pendingReplies);
  }
  assert.equal(requests.length, 2);
  const [rules, contextMessage, question] = requests[1];
  assert.match(rules.content, /简洁回答/);
  const history = JSON.parse(contextMessage.content).history;
  assert.deepEqual(history.map(record => record.text), ['推荐芯片', 'STM32']);
  assert.equal(history[1].replyTo, history[0].id);
  assert.deepEqual(question, {role: 'user', content: '它有几个串口？'});
});
