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

test('TrendRadar validates topic endpoints and keeps the legacy Steam configuration', () => {
  assert.deepEqual(readConfig(env).trendRadar, {});
  assert.throws(() => readConfig({...env, TRENDRADAR_MCP_URL: 'file:///etc'}), /TRENDRADAR_MCP_URL/);
  assert.throws(() => readConfig({...env, TRENDRADAR_AI_MCP_URL: 'http://localhost:3335/mcp?query=1'}),
    /TRENDRADAR_AI_MCP_URL/);
  const legacy = {...env, TRENDRADAR_MCP_URL: 'http://localhost:3333/mcp', TRENDRADAR_RSS_FEED: 'custom-steam'};
  assert.deepEqual(readConfig(legacy).trendRadar.steam, {
    url: 'http://localhost:3333/mcp', title: 'Steam 国区折扣', feeds: ['custom-steam']
  });
  const {trendRadar} = readConfig({...legacy, TRENDRADAR_STEAM_MCP_URL: 'http://localhost:3340/mcp',
    TRENDRADAR_JANDAN_MCP_URL: 'http://localhost:3334/mcp'});
  assert.deepEqual(trendRadar.steam, {url: 'http://localhost:3340/mcp', title: 'Steam 国区折扣', feeds: ['steam-cn-specials']});
  assert.deepEqual(trendRadar.jandan, {url: 'http://localhost:3334/mcp', title: '煎蛋无聊图', feeds: ['jandan-top']});
  assert.equal(trendRadar.ai, undefined);
});

test('/news queries only the selected TrendRadar endpoint and RSS feeds', async t => {
  const calls = [];
  const topics = [
    ['steam', ['steam-cn-specials']],
    ['jandan', ['jandan-top']],
    ['ai', ['ai-openai', 'ai-deepmind', 'ai-huggingface', 'ai-mit-review']],
    ['engineering', ['engineering-ieee', 'engineering-mit']],
    ['science', ['science-daily', 'science-phys', 'science-quanta']],
    ['medicine', ['medicine-xpress', 'medicine-sciencedaily']]
  ];
  const reader = createServer(async (request, response) => {
    const mcp = new Server({name: 'trendradar-fixture', version: '1.0.0'}, {capabilities: {tools: {}}});
    const transport = new StreamableHTTPServerTransport({sessionIdGenerator: undefined, enableJsonResponse: true});
    mcp.setRequestHandler(CallToolRequestSchema, async ({params}) => {
      calls.push({path: request.url, params});
      const result = calls.length <= topics.length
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
  const endpoints = Object.fromEntries(topics.map(([topic]) => [
    `TRENDRADAR_${topic.toUpperCase()}_MCP_URL`, `http://127.0.0.1:${reader.address().port}/mcp/${topic}`
  ]));
  const config = readConfig({...env, ...endpoints});
  const {bot, post, sent, asked} = await openBot(t, config);
  await post('removed', '/sgn');
  assert.equal(sent.length, 0);
  await post('steam', '/news steam');
  await post('steam', '<@!self> /news steam', 'GROUP_AT_MESSAGE_CREATE');
  await Promise.all(bot.pendingReplies);
  assert.deepEqual(sent[0][1], {msg_id: 'steam', msg_seq: 1, msg_type: 0,
    content: 'Steam 国区折扣 · 最近 7 天\n\n1. [Steam] 商店折扣\nhttps://store.steampowered.com/'});
  for (const [topic] of topics.slice(1)) {
    await post(topic, `<@!self> /news ${topic.toUpperCase()}`, 'GROUP_AT_MESSAGE_CREATE');
    await Promise.all(bot.pendingReplies);
  }
  assert.match(sent.find(([, reply]) => reply.msg_id === 'science')[1].content, /^科学资讯 · 最近 7 天/);
  await post('empty', '/news steam');
  await Promise.all(bot.pendingReplies);
  assert.equal(sent.at(-1)[1].content, 'TrendRadar 暂无可用新闻。');
  assert.deepEqual(calls, [...topics, topics[0]].map(([topic, feeds]) => ({path: `/mcp/${topic}`,
    params: {name: 'get_latest_rss', arguments: {feeds, days: 7, limit: 5}}})));
  assert.deepEqual(asked, []);
});

async function openBot(t, config) {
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
  async function post(id,content,type='GROUP_MESSAGE_CREATE',valid=true) {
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

test('/help and /news list the topic commands without calling the model', async t => {
  const {bot, post, sent, asked} = await openBot(t, readConfig(env));
  await post('help', '/help');
  await post('help', '<@!self> /help', 'GROUP_AT_MESSAGE_CREATE');
  await post('mentioned-help', '<@!self> /help', 'GROUP_AT_MESSAGE_CREATE');
  await Promise.all(bot.pendingReplies);
  assert.deepEqual(sent.map(([, reply]) => reply.msg_id), ['help', 'mentioned-help']);
  await post('menu', '/news');
  await post('unknown', '<@!self> /news constructor', 'GROUP_AT_MESSAGE_CREATE');
  await post('extra', '<@!self> /news ai extra', 'GROUP_AT_MESSAGE_CREATE');
  await Promise.all(bot.pendingReplies);
  const replies = Object.fromEntries(sent.map(([, reply]) => [reply.msg_id, reply.content]));
  assert.doesNotMatch(replies.help, /\/sgn/);
  for (const topic of ['steam', 'jandan', 'ai', 'engineering', 'science', 'medicine']) {
    assert.ok(replies.help.includes(`/news ${topic} —`));
    assert.ok(replies.menu.includes(`/news ${topic} —`));
  }
  assert.match(replies.unknown, /^未知资讯主题/);
  assert.match(replies.extra, /^未知资讯主题/);
  assert.deepEqual(asked, []);
});

test('signed group news commands report missing TrendRadar configuration without calling the model', async t => {
  const {bot, post, sent, asked, logs} = await openBot(t, readConfig(env));
  await post('bad','/news steam','GROUP_AT_MESSAGE_CREATE',false);
  await post('private','/news steam','C2C_MESSAGE_CREATE');
  await post('other-mention','<@!other> /news steam');
  await post('prefix','/newsletter steam');
  assert.equal(sent.length, 0);
  await post('one','/news steam');
  await post('one','<@!self> /news steam','GROUP_AT_MESSAGE_CREATE');
  await post('two','<@!self> /news steam','GROUP_AT_MESSAGE_CREATE');
  await Promise.all(bot.pendingReplies);
  assert.deepEqual(sent, [
    ['/v2/groups/group/messages', {msg_id: 'one', msg_seq: 1, msg_type: 0, content: 'Steam 国区折扣尚未配置 TrendRadar。'}],
    ['/v2/groups/group/messages', {msg_id: 'two', msg_seq: 1, msg_type: 0, content: 'Steam 国区折扣尚未配置 TrendRadar。'}]
  ]);
  assert.equal(asked.length, 0);
  assert.ok(!bot.groupMessages.snapshot('group').some(message => ['one', 'two'].includes(message.id) || message.isBot));
  assert.equal(logs.filter(log => log.stage === 'qq_news_replied').length, 2);

  await post('prompt','<@!self> 普通问答','GROUP_AT_MESSAGE_CREATE');
  await Promise.all(bot.pendingReplies);
  assert.deepEqual(asked,['普通问答']);
});
