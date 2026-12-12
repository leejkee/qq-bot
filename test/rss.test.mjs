import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {readConfig, readStartupConfig} from '../src/config.ts';
import {createCompletion} from '../src/llm.ts';
import {createGroupBot} from '../src/groups.ts';
import {createQqRssSender, sendRssNews} from '../src/qq-rss-push.ts';
import {readRssSources} from '../src/rss/config.ts';
import {downloadResource} from '../src/rss/http.ts';
import {readNews} from '../src/rss/news.ts';
import {parseRss} from '../src/rss/parser.ts';
import {openRssStore} from '../src/rss/store.ts';
import {runRssTopic} from '../src/rss/service.ts';

const fixture = name => readFileSync(new URL(`fixtures/${name}`, import.meta.url), 'utf8');
const rss = fixture('rss2.xml');
const atom = fixture('atom.xml');
const invalid = fixture('invalid-rss.xml');
const feedUrl = 'https://publisher.example/feeds/rss.xml';
const env = {BOT_APPID: 'app', BOT_SECRET: 'fixture', BOT_SANDBOX: 'true',
  LLM_CHAT_URL: 'https://model.example/chat', LLM_API_KEY: 'fixture', LLM_MODEL: 'model'};

test('RSS keeps HTML, plain text, image URLs and non-image Media RSS and enclosures', async () => {
  const [item, duplicate] = await parseRss(rss, feedUrl);
  assert.equal(item.guid, 'article-1');
  assert.equal(item.key, duplicate.key);
  assert.equal(item.title, 'News with media');
  assert.equal(item.text, 'First line Second line');
  assert.match(item.html, /<img/);
  assert.match(item.summaryHtml, /Short description/);
  assert.equal(item.link, 'https://publisher.example/articles/1');
  assert.equal(item.author, 'Reporter');
  assert.equal(item.publishedAt, '2026-12-12T08:00:00.000Z');
  assert.deepEqual(item.imageUrls.map(url => new URL(url).pathname).sort(), [
    '/clip-preview.jpg', '/enclosed.png', '/feeds/photos/body.jpg', '/group-image',
    '/hero.jpg', '/lazy.png', '/summary.png', '/thumb.jpg'
  ]);
  assert.equal(item.media.find(media => media.url.endsWith('hero.jpg')).attributes.width, '640');
  assert.deepEqual(item.media.filter(media => !media.image).map(({type}) => type), ['audio/mpeg', 'video/mp4']);
  assert.equal(item.media.find(media => media.type === 'audio/mpeg').length, '1234');
});

test('Atom keeps XHTML and enclosure links, including nested xml:base', async () => {
  const [item] = await parseRss(atom, 'https://redirect.example/feed');
  assert.equal(item.guid, 'urn:example:entry');
  assert.equal(item.author, 'Alice');
  assert.equal(item.link, 'https://atom.example/updates/topics/post');
  assert.equal(item.text, 'Atom body');
  assert.match(item.html, /<img/);
  assert.deepEqual(item.imageUrls, [
    'https://atom.example/updates/topics/attach.png', 'https://atom.example/updates/topics/inline.jpg'
  ]);
  assert.equal(item.media.find(media => media.type === 'audio/mpeg').image, false);
});

test('invalid XML rejects the whole feed and an empty feed produces no articles', async () => {
  await assert.rejects(parseRss(invalid, feedUrl));
  assert.deepEqual(await parseRss('<rss version="2.0"><channel><title>Empty</title></channel></rss>', feedUrl), []);
});

async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('RSS HTTP requests enforce body limits and validate literal, resolved and redirected hosts', async t => {
  const origin = await listen(t, (request, response) => {
    if (request.url === '/redirect') {
      response.writeHead(302, {location: origin.replace('127.0.0.1', '127.0.0.2') + '/feed'});
      response.end();
      return;
    }
    response.write('0123456789');
    response.end('too many bytes');
  });
  const signal = new AbortController().signal;
  await assert.rejects(downloadResource(origin, 20, signal), /non_public_address/);
  await assert.rejects(downloadResource(origin.replace('127.0.0.1', 'localhost'), 20, signal));
  await assert.rejects(downloadResource(origin + '/redirect', 100, signal, origin), /non_public_address/);
  await assert.rejects(downloadResource(origin, 12, signal, origin), /response_too_large/);
});

test('RSS pushes each story as one Markdown message and checkpoints the entire story', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'qq-bot-rss-'));
  t.after(() => rm(dataDir, {recursive: true, force: true}));
  const logs = [];
  t.mock.method(console, 'info', line => logs.push(JSON.parse(line)));
  let feed = rss.replace('</channel>', `
    <item><guid isPermaLink="false">same-link</guid><title>Duplicate link</title><link>https://publisher.example/articles/1</link></item>
    <item><title>Next article</title><link>https://publisher.example/articles/2</link><pubDate>Sat, 12 Dec 2026 09:00:00 GMT</pubDate></item>
  </channel>`);
  const origin = await listen(t, (_request, response) => {
    response.writeHead(200, {'content-type': 'application/rss+xml; charset=UTF-8'}).end(feed);
  });
  const path = join(dataDir, 'rss-sources.json');
  const sourceConfig = {
    id: 'test-news', name: 'Example', url: origin + '/feeds/rss.xml', category: '新闻', enabled: true,
    pollMinutes: 15, targetGroups: ['group', 'group'], pushLimit: 1, imageLimit: 2, allowPrivateOrigin: true
  };
  await writeFile(path, JSON.stringify([sourceConfig, sourceConfig]));
  assert.throws(() => readRssSources(path), /sources\[1\]\.id/);
  await writeFile(path, JSON.stringify([sourceConfig]));
  const config = readConfig({...env, RSS_SOURCES_FILE: path});
  const [source] = config.rssSources;
  assert.deepEqual(source.targetGroups, ['group']);
  assert.equal(source.trustedOrigin, origin);
  assert.equal(readConfig(env).rssSources.length, 0);

  const bot = createGroupBot(config, async () => assert.fail('RSS 不应调用 LLM'));
  const sent = [];
  bot.request.defaults.adapter = async request => {
    assert.equal(request.url, '/v2/groups/group/messages');
    sent.push(JSON.parse(request.data));
    return {data: {id: 'message-' + sent.length}, status: 200, headers: {}, config: request};
  };
  const send = createQqRssSender(bot);
  const signal = new AbortController().signal;
  const poll = () => runRssTopic([source], dataDir, send, signal);

  await poll();
  assert.deepEqual(sent.map(body => body.msg_type), [2]);
  assert.match(sent[0].markdown.content, /News with media\nFirst line Second line\n来源：Example · Reporter/);
  assert.match(sent[0].markdown.content, /\[阅读原文\]\(https:\/\/publisher\.example\/articles\/1\)/);
  assert.match(sent[0].markdown.content, /!\[配图 #640px #360px\]\(https:\/\/publisher\.example\/hero.jpg\)/);
  assert.doesNotMatch(sent[0].markdown.content, /127\.0\.0\.1/);
  assert.equal(sent[0].markdown.force_verify_image_resource, true);
  assert.equal(sent[0].msg_id, undefined);
  const state = await openRssStore(dataDir, [source]);
  assert.equal(state.records.length, 2);
  assert.equal(state.records[0].deliveries[0].nextPart, 3);
  assert.equal(state.records[0].item.imageUrls.length, 8);
  assert.match(state.records[0].item.html, /<img/);
  assert.equal(state.records[0].item.media.find(media => media.type === 'audio/mpeg').length, '1234');

  await poll();
  assert.deepEqual(sent.map(body => body.msg_type), [2, 2]);
  assert.match(sent[1].markdown.content, /Next article/);
  assert.equal(sent[1].markdown.force_verify_image_resource, undefined);
  feed = invalid;
  await poll();
  assert.ok(logs.some(log => log.stage === 'rss_collect_failed' && log.reason === 'invalid_feed'));
  assert.equal(sent.length, 2);
});

test('RSS retries only confirmed image or Markdown rejections and preserves the reply ID', async () => {
  const bot = createGroupBot(readConfig(env), async () => assert.fail());
  const article = {media:[{url:'https://cdn.example/b.png',attributes:{width:'500',height:'400'}}],text:'Title ![injected](https://bad.example)', imageLimit:2,
    imageUrls:['http://127.0.0.1/a','https://cdn.example/a(1).png','https://cdn.example/b.png']};
  const sent = [];
  let errors;
  bot.request.defaults.adapter = async req => {
    sent.push(JSON.parse(req.data));
    const code = errors.shift();
    if (code === 'timeout') throw new Error('timeout');
    if (code) throw Object.assign(new Error('rejected'), {config:req, response:{
      status:400, data:JSON.stringify({code}), headers:{}, config:req
    }});
    return {data:{id:'receipt'},status:200,headers:{},config:req};
  };
  const run = () => sendRssNews(bot,'group',[article],undefined,{heading:'Topic',messageId:'ref'});
  errors = [304010,50056];
  await run();
  assert.deepEqual(sent.map(m => [m.msg_type,m.msg_id,m.msg_seq]), [[2,'ref',1],[2,'ref',1],[0,'ref',1]]);
  assert.match(sent[0].markdown.content,/a%281%29.png/);
  assert.match(sent[0].markdown.content,/#500px #400px.*b.png/);
  assert.doesNotMatch(sent[0].markdown.content,/127\.0\.0\.1|!\[injected/);
  assert.doesNotMatch(sent[1].markdown.content,/cdn.example/);
  assert.equal(sent[2].content,'Topic\n\n' + article.text);
  sent.length = 0;
  errors = [503018];
  await run();
  assert.equal(sent.length,2);
  assert.equal(sent[1].msg_type,2);
  assert.doesNotMatch(sent[1].markdown.content,/cdn.example/);
  sent.length = 0;
  errors = [40034141];
  await sendRssNews(bot, 'group', [{text:'新闻标题\nhttps://news.example/', link:'https://news.example/',
    imageUrls:['http://cdn.example/insecure.png','https://cdn.example/ai.png'],imageLimit:1}],
    undefined,{heading:'AI',messageId:'ai'});
  assert.equal(sent.length,2);
  assert.match(sent[0].markdown.content,/https:\/\/cdn.example\/ai.png/);
  assert.equal(sent[0].markdown.force_verify_image_resource,true);
  assert.deepEqual(sent[1], {msg_id:'ai',msg_seq:1,msg_type:2,
    markdown:{content:'## AI\n\n新闻标题\n[阅读原文](https://news.example/)'}});
  sent.length = 0;
  errors = [503016];
  await sendRssNews(bot, 'group', [{text:'新闻标题\nhttps://news.example/', link:'https://news.example/',
    imageUrls:[],imageLimit:1}],undefined,{heading:'AI',messageId:'ai'});
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], {msg_id:'ai',msg_seq:1,msg_type:0,content:'AI\n\n新闻标题'});
  for (const code of ['timeout',304080,304049,12345]) {
    sent.length = 0;
    errors = [code];
    await assert.rejects(run());
    assert.equal(sent.length,1);
  }
});

test('explicit startup configuration controls topics, templates and delivered images', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qq-rss-topics-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const start = () => readStartupConfig(env, dir);
  const path = join(dir, 'subscriptions.json');
  const init = join(dir, 'init.config');
  const errors = [];
  t.mock.method(console, 'error', line => errors.push(JSON.parse(line)));
  t.mock.method(console, 'info', () => {});
  await writeFile(init, '');
  assert.deepEqual(start().rssSources, []);
  await writeFile(init, 'QQBOT_CONFIG_DIR=' + dir + '\nRSS_SOURCES_FILE=subscriptions.json\n');
  assert.deepEqual(start().rssSources, []);
  assert.equal(errors.at(-1).path, path);

  const currentFeed = rss.replace('Sat, 12 Dec 2026 08:00:00 GMT', new Date().toUTCString());
  const origin = await listen(t, (_request, res) => res.end(currentFeed));
  const topic = {id:'humor', name:'今日趣闻', query:{template:'{index} / {title}\n{link}'},
    push:{template:'{summary}\n来源：{source}', images:'first'}, sources:[
      {id:'jokes', name:'趣闻集', url:origin, allowPrivateOrigin:true, targetGroups:['group']}
    ]};
  const save = () => writeFile(path, JSON.stringify({topics:[topic]}));
  await save();
  const [source] = start().rssSources;
  const sent = [];
  const signal = new AbortController().signal;
  await runRssTopic([source], dir, async (_group, message) => sent.push(message), signal);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].imageLimit, 1);
  assert.equal(sent[0].text, 'First line Second line\n来源：趣闻集');
  const statePath = join(dir, 'rss', 'topic-humor.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(state.records[0].item.imageUrls.length, 8);
  const reply = await readNews('humor', [source], dir);
  assert.deepEqual(reply.articles[0].imageUrls, state.records[0].item.imageUrls);
  assert.equal(reply.heading, '今日趣闻 · 最近 7 天');
  assert.equal(reply.articles[0].text, '1 / News with media\nhttps://publisher.example/articles/1');

  delete topic.push.images;
  await save();
  assert.equal(start().rssSources[0].imageLimit, 1);
  topic.push.images = 'none';
  await save();
  assert.equal(start().rssSources[0].imageLimit, 0);
  topic.push.images = 'all';
  topic.push.maxImages = 2;
  await save();
  assert.equal(start().rssSources[0].imageLimit, 2);
  topic.push.template = '{index}';
  await save();
  assert.deepEqual(start().rssSources, []);
  assert.match(errors.at(-1).reason, /humor.*push.template/);
  await writeFile(path, '{"topics":[]}');
  assert.deepEqual(start().rssSources, []);
  assert.equal(errors.length, 2);
});

test('RSS batches Chinese titles per topic, keeps metadata and retries missing titles only', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qq-rss-summary-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const sources = readRssSources(new URL('../rss-sources.example.json', import.meta.url));
  for (const source of sources) assert.equal(source.llmSummary, source.category !== 'steam');
  const hits = [];
  const origin = await listen(t, (req, res) => {
    hits.push(req.url);
    const name = req.url.slice(1);
    res.end('<rss version="2.0"><channel><title>Fixture</title><item><title>News ' + name +
      '</title><link>https://example.org/' + name + '</link><description><![CDATA[body hidden<img src="/photo.png">]]></description></item></channel></rss>');
  });
  const group = sources.filter(s => s.category === 'ai').slice(0,2).map((s,i) =>
    ({...s, url: origin+'/'+i, trustedOrigin:origin}));
  const requests = [];
  const complete = createCompletion({model:'deepseek-flash', key:'fixture', webSearch:true,
    url:'https://api.deepseek.com/chat/completions', timeoutMs:5000}, async (_, options) => {
    requests.push(JSON.parse(options.body));
    const content = [
      'invalid JSON',
      JSON.stringify({titles:[{id:1, title:'第二条新闻', link:'bad', imageUrls:[]}, {id:0,title:'invalid'}]}),
      JSON.stringify({titles:[{id:0, title:'第一条新闻'}]})
    ][requests.length-1];
    return Response.json({choices:[{message:{content}}]});
  });
  const poll = () => runRssTopic(group, dir, async () => {}, new AbortController().signal, complete);
  await poll();
  const original = (await openRssStore(dir,group)).records.map(r => r.item);
  assert.equal(original.length, 2);
  assert.equal(original[0].zhTitle, undefined);
  await poll();
  await poll();
  await poll();
  assert.equal(requests.length,3);
  assert.deepEqual(requests.map(r => JSON.parse(r.messages[1].content).length), [2,2,1]);
  assert.ok(requests.every(r => !r.tools));
  assert.doesNotMatch(JSON.stringify(requests), /example\.org|photo\.png|body hidden/);
  const saved = (await openRssStore(dir,group)).records;
  assert.deepEqual(saved.map(r => r.item), original.map((item,i) => ({...item,zhTitle:['第一条新闻','第二条新闻'][i]})));
  assert.ok((await readNews('ai',group,dir)).articles.every(a => a.text.includes('条新闻')));
  const off = group.map(s => ({...s,llmSummary:false}));
  assert.ok((await readNews('ai',off,dir)).articles.every(a => a.text.includes('News ')));
  await runRssTopic(off, join(dir,'disabled'), async () => {}, new AbortController().signal, complete);
  assert.equal(requests.length,3);
  assert.ok(hits.every(hit => ['/0','/1'].includes(hit)));
});

test('RSS logs HTTP 403 and recovers on the next successful fetch', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'qq-blocked-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const logs = [];
  t.mock.method(console, 'info', line => logs.push(JSON.parse(line)));
  const source = readRssSources(new URL('../rss-sources.example.json', import.meta.url)).find(s => s.category === 'ai');
  const path = '/feed';
  let blocked = true;
  const origin = await listen(t, (req, res) => {
    if (req.url !== path) return res.writeHead(404).end();
    if (blocked) return res.writeHead(403).end('restricted');
    res.end('<rss version="2.0"><channel><title>测试订阅</title><item><title>图片</title>' +
      '<link>https://news.example/t/123</link><description><![CDATA[<img src="https://img.example/photo.jpg">]]></description></item></channel></rss>');
  });
  const group = [{...source, url:origin+path, trustedOrigin:origin}];
  const poll = () => runRssTopic(group,dir,async () => {},new AbortController().signal);
  await poll();
  assert.ok(logs.some(l => l.stage === 'rss_collect_failed' && l.http_status === 403));
  blocked = false;
  await poll();
  const reply = await readNews('ai', group, dir);
  assert.equal(reply.kind, 'ok');
  assert.deepEqual(reply.articles[0].imageUrls, ['https://img.example/photo.jpg']);
});
