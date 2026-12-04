import assert from 'node:assert/strict';
import {createPrivateKey, sign} from 'node:crypto';
import {createServer} from 'node:http';
import test from 'node:test';
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {CallToolRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {readConfig} from '../src/config.ts';
import {createGroupBot} from '../src/groups.ts';

const env={BOT_APPID:'app',BOT_SECRET:'fixture!',BOT_SANDBOX:'false',
  LLM_CHAT_URL:'https://model.example/chat',LLM_API_KEY:'fixture',LLM_MODEL:'model'};
const topicId = 'a'.repeat(64);

test('TrendRadar requires a valid MCP endpoint and reuses the configured news command', () => {
  assert.equal(readConfig(env).trendRadar, undefined);
  assert.throws(() => readConfig({...env, TRENDRADAR_MCP_URL: 'file:///etc'}), /TRENDRADAR_MCP_URL/);
  const config = readConfig({...env, TRENDRADAR_MCP_URL: 'http://localhost:3333/mcp',
    NEWSBRIEF_COMMAND: '新闻'});
  assert.equal(config.newsCommand, '/新闻');
  assert.equal(config.trendRadar.url, 'http://localhost:3333/mcp');
});

test('the news command defaults to /sgn and can be overridden', () => {
  assert.equal(readConfig(env).newsCommand, '/sgn');
  assert.equal(readConfig(env).newsbrief, undefined);
  assert.equal(readConfig({...env, NEWSBRIEF_COMMAND: '/新闻'}).newsCommand, '/新闻');
  assert.throws(() => readConfig({...env, NEWSBRIEF_COMMAND: 'news more'}), /NEWSBRIEF_COMMAND/);
  assert.throws(() => readConfig({...env, NEWSBRIEF_COMMAND: '/help'}), /NEWSBRIEF_COMMAND/);
  assert.deepEqual(readConfig({...env, NEWSBRIEF_TOPIC_ID: topicId}).newsbrief, {
    baseUrl: 'http://127.0.0.1:8080/', topicId
  });
  assert.throws(() => readConfig({...env, NEWSBRIEF_TOPIC_ID: '../other'}), /NEWSBRIEF_TOPIC_ID/);
  assert.throws(() => readConfig({...env, NEWSBRIEF_TOPIC_ID: topicId, NEWSBRIEF_BASE_URL: 'file:///etc'}), /NEWSBRIEF_BASE_URL/);
});

test('/sgn prefers TrendRadar over newsbrief and never calls the model', async t => {
  const calls = [];
  const reader = createServer(async (request, response) => {
    const mcp = new Server({name: 'trendradar-fixture', version: '1.0.0'}, {capabilities: {tools: {}}});
    const transport = new StreamableHTTPServerTransport({sessionIdGenerator: undefined, enableJsonResponse: true});
    mcp.setRequestHandler(CallToolRequestSchema, async ({params}) => {
      calls.push(params);
      const result = calls.length === 1
        ? {success: true, data: [{title: '商店折扣', feed_name: 'Steam', url: 'https://store.steampowered.com/'}]}
        : {success: false, error: {code: 'DATA_NOT_FOUND'}};
      const serialized = JSON.stringify(result);
      return {content: [{type: 'text', text: serialized}],
        ...(calls.length === 1 ? {structuredContent: {result: serialized}} : {})};
    });
    response.once('close', () => void mcp.close());
    await mcp.connect(transport);
    await transport.handleRequest(request, response);
  });
  await new Promise((resolve, reject) => {
    reader.once('error', reject);
    reader.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => reader.close(resolve)));
  const config = readConfig({...env, NEWSBRIEF_TOPIC_ID: topicId,
    TRENDRADAR_MCP_URL: `http://127.0.0.1:${reader.address().port}/mcp`,
    TRENDRADAR_RSS_FEED: 'steam-cn-specials'});
  const {bot, post, sent, asked} = await openBot(t, config);
  await post('removed', '/news');
  assert.equal(sent.length, 0);
  await post('rss', '/sgn');
  await post('rss', '<@!self> /sgn', 'GROUP_AT_MESSAGE_CREATE');
  await Promise.all(bot.pendingReplies);
  assert.deepEqual(sent[0][1], {msg_id: 'rss', msg_seq: 1, msg_type: 0,
    content: 'TrendRadar · 最近 7 天 RSS\n\n1. [Steam] 商店折扣\nhttps://store.steampowered.com/'});
  await post('empty', '/sgn');
  await Promise.all(bot.pendingReplies);
  assert.equal(sent[1][1].content, 'TrendRadar 暂无可用新闻。');
  assert.deepEqual(calls, Array(2).fill({name: 'get_latest_rss',
    arguments: {feeds: ['steam-cn-specials'], days: 7, limit: 5}}));
  assert.deepEqual(asked, []);
});

async function openBot(t, config, rejectMarkdownFor) {
  const sent=[], asked=[], logs=[];
  t.mock.method(console,'info',line=>logs.push(JSON.parse(line)));
  const bot=createGroupBot(config,async question=>{
    asked.push(question);
    return {ok:true,text:'正常问答'};
  });
  bot.self_id='self';
  bot.request.defaults.adapter=async request=>{
    const body=JSON.parse(request.data);
    sent.push([request.url,body]);
    if (body.msg_id === rejectMarkdownFor && body.msg_type === 2) {
      throw Object.assign(new Error('format rejected'), {config: request, response: {
        status: 400, data: JSON.stringify({code: 50056}), headers: {}, config: request
      }});
    }
    return {data:{id:'reply-'+body.msg_id+'-'+body.msg_seq},status:200,headers:{},config:request};
  };
  const server=bot.receiver.handler.server;
  const listen=server.listen;
  t.mock.method(server,'listen',function(){return listen.call(this,0,'127.0.0.1');});
  await bot.receiver.start(bot.sessionManager);
  t.after(()=>bot.receiver.stop(bot.sessionManager));
  const key=createPrivateKey({format:'der',type:'pkcs8',key:Buffer.concat([
    Buffer.from('302e020100300506032b657004220420','hex'),Buffer.from(env.BOT_SECRET.repeat(4))
  ])});
  async function post(id,content='/sgn',type='GROUP_MESSAGE_CREATE',valid=true) {
    const body=JSON.stringify({op:0,t:type,d:{id,group_openid:'group',author:{member_openid:'member'},content}});
    const signature=sign(null,Buffer.from('123'+(valid ? body : 'invalid')),key).toString('hex');
    const reply=await fetch('http://127.0.0.1:'+server.address().port+'/qq/callback',{
      method:'POST',body,headers:{'x-signature-timestamp':'123','x-signature-ed25519':signature}
    });
    await reply.text();
    assert.equal(reply.status,valid ? 200 : 401);
  }
  return {bot, post, sent, asked, logs};
}

test('/help lists /sgn and replies once without calling the model', async t => {
  const {bot, post, sent, asked} = await openBot(t, readConfig(env));
  await post('help', '/help');
  await post('help', '<@!self> /help', 'GROUP_AT_MESSAGE_CREATE');
  await post('mentioned-help', '<@!self> /help', 'GROUP_AT_MESSAGE_CREATE');
  await Promise.all(bot.pendingReplies);
  assert.deepEqual(sent.map(([, reply]) => reply), ['help', 'mentioned-help'].map(msg_id => ({
    msg_id, msg_seq: 1, msg_type: 0,
    content: '命令使用帮助\n/help — 查看命令帮助\n/sgn — 本周 Steam 折扣一览'
  })));
  assert.deepEqual(asked, []);
});

test('signed group news commands send one plain text reply without calling the model when newsbrief is unconfigured', async t => {
  const {bot, post, sent, asked, logs} = await openBot(t, readConfig(env));
  await post('bad','/sgn','GROUP_AT_MESSAGE_CREATE',false);
  await post('private','/sgn','C2C_MESSAGE_CREATE');
  await post('other-mention','<@!other> /sgn');
  await post('prefix','/sgn extra');
  assert.equal(sent.length, 0);
  await post('one','/sgn');
  await post('one','<@!self> /sgn','GROUP_AT_MESSAGE_CREATE');
  await post('two','<@!self> /sgn','GROUP_AT_MESSAGE_CREATE');
  await Promise.all(bot.pendingReplies);
  assert.deepEqual(sent, [
    ['/v2/groups/group/messages', {msg_id: 'one', msg_seq: 1, msg_type: 0, content: 'no news'}],
    ['/v2/groups/group/messages', {msg_id: 'two', msg_seq: 1, msg_type: 0, content: 'no news'}]
  ]);
  assert.equal(asked.length, 0);
  assert.ok(!bot.groupMessages.snapshot('group').some(message => ['one', 'two'].includes(message.id) || message.isBot));
  assert.equal(logs.filter(log => log.stage === 'qq_news_replied').length, 2);

  await post('prompt','<@!self> 普通问答','GROUP_AT_MESSAGE_CREATE');
  await Promise.all(bot.pendingReplies);
  assert.deepEqual(asked,['普通问答']);
});

test('/sgn replies with the latest published issue and preserves the original message ID', async t => {
  const heading = '## 新闻简报 · 第 3 期（2026-12-01）\n\n';
  const item = '- **Game**：五折 [原文](<https://example.org/Game_(1)>)';
  const issue = {topic_id: topicId, issue_no: 3, generated_on: '2026-12-01', body_md: item};
  const requests = [];
  let status = 200;
  let body = issue;
  const reader = createServer((request, response) => {
    requests.push([request.method, request.url]);
    response.writeHead(status, {'content-type': 'application/json'}).end(JSON.stringify(body));
  });
  await new Promise((resolve, reject) => {
    reader.once('error', reject);
    reader.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => reader.close(resolve)));
  const config = readConfig({...env, NEWSBRIEF_TOPIC_ID: topicId,
    NEWSBRIEF_BASE_URL: `http://127.0.0.1:${reader.address().port}`});
  const {bot, post, sent, asked, logs} = await openBot(t, config, 'long');

  await post('one');
  await post('one', '<@!self> /sgn', 'GROUP_AT_MESSAGE_CREATE');
  await Promise.all(bot.pendingReplies);
  assert.deepEqual(sent[0], ['/v2/groups/group/messages', {
    msg_id: 'one', msg_seq: 1, msg_type: 2,
    markdown: {content: heading + '- **Game**：五折 [原文](https://example.org/Game_%281%29)'}
  }]);
  assert.equal(sent.length, 1);
  assert.equal(requests.length, 1);

  body = {...issue, body_md: `${item} 🎮\n`.repeat(200)};
  await post('long');
  await Promise.all(bot.pendingReplies);
  const parts = sent.filter(([, reply]) => reply.msg_id === 'long').map(([, reply]) => reply);
  assert.deepEqual(parts.map(reply => [reply.msg_type, reply.msg_seq]), [[2, 1], [0, 1], [0, 2], [0, 3], [0, 4]]);
  assert.match(parts[1].content, /原文 \(https:\/\/example\.org\/Game_%281%29\)/);
  assert.doesNotMatch(parts[1].content, /\*\*/);
  assert.match(parts.at(-1).content, /余下内容/);

  for (const [id, code, message] of [
    ['empty', 404, '这个主题还没有发布简报。'],
    ['missing', 404, '新闻主题配置有误，请联系管理员。'],
    ['offline', 503, '暂时无法读取新闻，请稍后再试。']
  ]) {
    status = code;
    body = {error: {empty: 'no_issue', missing: 'topic_not_found', offline: 'internal_error'}[id]};
    await post(id);
    await Promise.all(bot.pendingReplies);
    assert.deepEqual(sent.at(-1)[1], {msg_id: id, msg_seq: 1, msg_type: 0, content: message});
  }
  assert.equal(asked.length, 0);
  assert.equal(requests.length, 5);
  assert.ok(requests.every(([method, path]) => method === 'GET' && path === `/v1/topics/${topicId}/issues/latest`));
  assert.ok(logs.some(log => log.stage === 'qq_news_replied' && log.issue_no === 3 && log.parts === 4));
});
