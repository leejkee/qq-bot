import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {runRssTopic} from '../src/rss/service.ts';
import {createPrivateKey, sign} from 'node:crypto';
import {mkdtemp, rm, mkdir, writeFile, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test from 'node:test';
import {openRssStore, addRssItems} from '../src/rss/store.ts';
import {parseSteamSpecials} from '../src/rss/steam.ts';
import {readConfig} from '../src/config.ts';
import {createGroupBot} from '../src/groups.ts';

const env={RSS_SOURCES_FILE:resolve('rss-sources.example.json'),BOT_APPID:'app',BOT_SECRET:'fixture!',BOT_SANDBOX:'false',
  LLM_CHAT_URL:'https://model.example/chat',LLM_API_KEY:'fixture',LLM_MODEL:'model'};

async function isolatedConfig(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'bot-news-'));
  t.after(() => rm(dataDir, {recursive: true, force: true}));
  return readConfig({...env, QQBOT_DATA_DIR: dataDir});
}

test('/news reads only recent items in the selected topic across sources', async t => {
  const config = await isolatedConfig(t);
  const ai = config.rssSources.filter(s => s.category === 'ai');
  assert.equal(ai.length, 4);
  assert.ok(config.rssSources.every(s => s.enabled && !s.targetGroups.length));
  for (const [i, source] of [ai[0], ai[1], config.rssSources.find(s => s.category === 'science')].entries()) {
    const store = await openRssStore(config.dataDir, [source]);
    const items = Array.from({length: 6}, (_, n) => ({
      key: String(n), title: source.name + n, publishedAt: new Date(Date.now() - (n * 100 + i + 1) * 1000).toISOString(),
      link: 'https://news.example/' + (n === 0 ? 'shared' : i + '-' + n), text: '', html: '', imageUrls: [], media: []
    }));
    items.push({...items[0], key:'old', link: 'https://news.example/old', title:'过期条目', publishedAt:'2000-01-01T00:00:00Z'});
    addRssItems(store.records, items, source);
    await store.save();
  }
  const {bot, post, sent, asked} = await openBot(t, config);
  await post('ai', '<@!self> /news AI', 'GROUP_AT_MESSAGE_CREATE');
  await Promise.all(bot.pendingReplies);
  const reply = sent[0][1].markdown.content;
  assert.match(reply, /^## AI 资讯 · 最近 7 天/);
  assert.match(reply, /OpenAI1/);
  assert.match(reply, /Google DeepMind1/);
  assert.equal(reply.match(/https:\/\/news.example\/shared/g)?.length, 1);
  assert.equal(reply.match(/^\d+、/gm)?.length, 5);
  assert.doesNotMatch(reply, /过期条目|ScienceDaily/);
  assert.deepEqual(asked, []);
});

test('Steam adapter preserves regional deal filters, discount price and repeat offers', () => {
  const now = new Date('2026-05-01T00:00:00Z');
  const deal = {id: 10, type: 0, currency: 'CNY', discounted: true, name: 'Game', original_price: 6000,
    final_price: 3000, discount_percent: 50, discount_expiration: now.valueOf() / 1000 + 86400};
  const parse = items => parseSteamSpecials(Buffer.from(JSON.stringify({specials: {items}})), now);
  const items = parse([deal, {...deal, currency:'USD'}, {...deal, id:2138330}, {...deal, discount_expiration:1}]);
  assert.equal(items.length, 1);
  assert.match(items[0].title, /¥30.00（-50%）/);
  assert.match(items[0].text, /原价 ¥60.00/);
  const records = [];
  const source = readConfig(env).rssSources.find(s => s.format === 'steam-specials');
  assert.equal(addRssItems(records, items, source), 1);
  assert.equal(addRssItems(records, items, source), 0);
  assert.equal(addRssItems(records, parse([{...deal, discount_expiration: deal.discount_expiration + 86400}]), source), 1);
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
    if (request.url.endsWith('/files')) return {data:{file_info:'upload'},status:200,headers:{},config:request};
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
  for (const topic of ['steam', 'ai', 'engineering', 'science', 'medicine']) {
    assert.ok(replies.help.includes(`/news ${topic} —`));
    assert.ok(replies.menu.includes(`/news ${topic} —`));
  }
  assert.match(replies.unknown, /^未知资讯主题/);
  assert.match(replies.extra, /^未知资讯主题/);
  assert.deepEqual(asked, []);
});

test('signed group news commands report empty local stores without calling the model', async t => {
  const {bot, post, sent, asked, logs} = await openBot(t, await isolatedConfig(t));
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
    ['/v2/groups/group/messages', {msg_id: 'one', msg_seq: 1, msg_type: 0, content: '该主题近 7 天暂无已采集的新闻。'}],
    ['/v2/groups/group/messages', {msg_id: 'two', msg_seq: 1, msg_type: 0, content: '该主题近 7 天暂无已采集的新闻。'}]
  ]);
  assert.equal(asked.length, 0);
  assert.ok(!bot.groupMessages.snapshot('group').some(message => ['one', 'two'].includes(message.id) || message.isBot));
  assert.equal(logs.filter(log => log.stage === 'qq_news_replied').length, 2);

  await post('prompt','<@!self> 普通问答','GROUP_AT_MESSAGE_CREATE');
  await Promise.all(bot.pendingReplies);
  assert.deepEqual(asked,['普通问答']);
});

test('topic pool retains 14 articles across sources and isolates other topics after restart', async t => {
  const {dataDir, rssSources} = await isolatedConfig(t);
  const ai = rssSources.filter(s => s.category === 'ai');
  const science = rssSources.filter(s => s.category === 'science');
  const article = n => ({key:String(n), title:String(n), imageUrls:[], text:'', html:'', media:[],
    publishedAt:new Date(Date.now() - (30 - n) * 1000).toISOString()});
  const pool = await openRssStore(dataDir, ai);
  const other = await openRssStore(dataDir, science);
  const now = new Date().toISOString();
  other.collect(science[0], [article(0)], now);
  await other.save();
  pool.collect(ai[0], Array.from({length: 8}, (_, n) => article(2*n)), now);
  pool.collect(ai[1], Array.from({length: 8}, (_, n) => article(2*n+1)), now);
  await pool.save();
  const reopened = await openRssStore(dataDir, ai);
  assert.deepEqual(reopened.records.map(r => r.item.key), Array.from({length:14}, (_, n) => String(n+2)));
  reopened.collect(ai[0], [article(16), article(14), article(0)], now);
  await reopened.save();
  assert.deepEqual((await openRssStore(dataDir, ai)).records.map(r => r.item.key),
    Array.from({length:14}, (_, n) => String(n+3)));
  assert.deepEqual((await openRssStore(dataDir, science)).records.map(r => r.item.key), ['0']);
});

test('an unchanged undated feed cannot cycle evicted articles back into the pool', async t => {
  const {dataDir, rssSources} = await isolatedConfig(t);
  const group = rssSources.filter(s => s.category === 'ai');
  const items = Array.from({length:30}, (_, n) => ({key:String(n), imageUrls:[]}));
  for (const date of ['2026-12-11T00:00:00Z', '2026-12-11T12:00:00Z']) {
    const pool = await openRssStore(dataDir, group);
    pool.collect(group[0], items, date);
    await pool.save();
    assert.deepEqual(pool.records.map(r => r.item.key), items.slice(0,14).reverse().map(i => i.key));
  }
});

test('legacy sources merge into a bounded topic file without resetting pending images', async t => {
  const {dataDir, rssSources} = await isolatedConfig(t);
  const group = rssSources.filter(s => s.category === 'ai');
  const directory = join(dataDir, 'rss');
  await mkdir(directory);
  for (const [i, source] of group.slice(0,2).entries()) {
    const records = Array.from({length:10}, (_, n) => ({
      item:{key:String(n)}, collectedAt:new Date((i*10+n)*1000).toISOString(),
      imageCount:2, deliveries:[{groupId:'group', nextPart:2, imageAttempts:1}]
    }));
    await writeFile(join(directory, 'source-' + source.id + '.json'), JSON.stringify({version:1, records}));
  }
  const pool = await openRssStore(dataDir, group);
  await pool.save();
  const state = JSON.parse(await readFile(join(directory, 'topic-ai.json'), 'utf8'));
  assert.equal(state.records.length, 14);
  assert.equal(state.records[0].item.key, '6');
  assert.equal(state.records[0].sourceId, group[0].id);
  assert.equal(state.records.at(-1).sourceId, group[1].id);
  assert.equal(state.records.at(-1).deliveries[0].nextPart, 2);
});

test('/news keeps each lead image below its article in a single reply without fetching images', async t => {
  const config = await isolatedConfig(t);
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    const items = ['Alpha','Beta'].map(name =>
      '<item><title>'+name+'</title><link>https://example.org/'+name+'</link><description><![CDATA[' +
      '<img src="/internal"><img src="https://cdn.example/'+name+'.png"><img src="https://cdn.example/extra.png">' +
      ']]></description></item>');
    res.end('<rss version="2.0"><channel><title>Images</title>'+items.join('')+'</channel></rss>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const source = {...config.rssSources.find(s => s.category === 'ai'), url:origin+'/feed',
    trustedOrigin:origin, name:'Phys.org Breaking News', imageLimit:0};
  config.rssSources = [source];
  const {bot, post, sent} = await openBot(t, config);
  await runRssTopic([source], config.dataDir, async () => assert.fail('unexpected push'), new AbortController().signal);
  const path = join(config.dataDir,'rss','topic-ai.json');
  const before = await readFile(path, 'utf8');
  await post('photos', '/news ai');
  await Promise.all(bot.pendingReplies);
  assert.deepEqual(requests, ['/feed']);
  assert.equal(sent.length, 1);
  const [endpoint,body] = sent[0];
  assert.equal(endpoint,'/v2/groups/group/messages');
  assert.deepEqual([body.msg_type,body.msg_id,body.msg_seq],[2,'photos',1]);
  assert.equal(body.content,undefined);
  assert.equal(body.markdown.force_verify_image_resource,true);
  assert.ok(body.markdown.content.includes('【Phys.org Breaking News】'));
  const blocks = body.markdown.content.split('\n\n***\n\n');
  assert.equal(blocks.length,2);
  for (const name of ['Alpha','Beta']) {
    const block = blocks.find(b => b.includes('https://example.org/'+name));
    assert.ok(block.endsWith('![配图 #640px #360px](https://cdn.example/'+name+'.png)'));
    assert.doesNotMatch(block,/internal|extra.png/);
  }
  assert.equal(await readFile(path,'utf8'), before);
});
