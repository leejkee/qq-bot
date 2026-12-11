import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {readConfig, readStartupConfig} from '../src/config.ts';
import {createGroupBot} from '../src/groups.ts';
import {createQqRssSender} from '../src/qq-rss-push.ts';
import {readRssSources} from '../src/rss/config.ts';
import {downloadResource} from '../src/rss/http.ts';
import {readNews} from '../src/rss/news.ts';
import {parseRss} from '../src/rss/parser.ts';
import {runRssSource} from '../src/rss/service.ts';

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

test('RSS preserves image URLs on disk and resumes each group after partial delivery', async t => {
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
  const sent = [], uploads = [], requestedImages = [];
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWnUAAAAASUVORK5CYII=', 'base64');
  bot.request.defaults.adapter = async request => {
    const body = JSON.parse(request.data);
    if (request.url === '/v2/groups/group/files') {
      uploads.push(body);
      return {data: {file_info: 'image-' + uploads.length}, status: 200, headers: {}, config: request};
    }
    assert.equal(request.url, '/v2/groups/group/messages');
    if (body.media?.file_info === 'image-2') throw new Error('fixture transient failure');
    sent.push(body);
    return {data: {id: 'message-' + sent.length}, status: 200, headers: {}, config: request};
  };
  const send = createQqRssSender(bot, async url => {
    requestedImages.push(url);
    return {bytes: png, url};
  });
  const signal = new AbortController().signal;
  const poll = () => runRssSource(source, dataDir, send, signal);

  await poll();
  assert.deepEqual(sent.map(body => body.msg_type), [0, 7]);
  assert.match(sent[0].content, /\[新闻\] News with media\nFirst line Second line\n来源：Example · Reporter/);
  assert.match(sent[0].content, /https:\/\/publisher\.example\/articles\/1/);
  assert.equal(sent[0].msg_id, undefined);
  const state = JSON.parse(await readFile(join(dataDir, 'rss', 'source-test-news.json'), 'utf8'));
  assert.equal(state.records.length, 2);
  assert.equal(state.records[0].deliveries[0].nextPart, 2);
  assert.equal(state.records[0].item.imageUrls.length, 8);
  assert.match(state.records[0].item.html, /<img/);
  assert.equal(state.records[0].item.media.find(media => media.type === 'audio/mpeg').length, '1234');

  await poll();
  assert.deepEqual(sent.map(body => body.msg_type), [0, 7, 0]);
  feed = invalid;
  await poll();
  assert.deepEqual(sent.map(body => body.msg_type), [0, 7, 0, 7]);
  assert.deepEqual(requestedImages, [state.records[0].item.imageUrls[0],
    state.records[0].item.imageUrls[1], state.records[0].item.imageUrls[1]]);
  assert.deepEqual(uploads, Array(3).fill({file_type: 1, srv_send_msg: false, file_data: png.toString('base64')}));
  assert.ok(logs.some(log => log.stage === 'rss_collect_failed' && log.reason === 'invalid_feed'));
  await poll();
  assert.equal(sent.length, 4);
});

test('QQ retries media upload with a public URL when byte upload is unavailable', async () => {
  const bot = createGroupBot(readConfig(env), async () => assert.fail('RSS 不应调用 LLM'));
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const url = 'https://publisher.example/image.png';
  const requests = [];
  bot.request.defaults.adapter = async request => {
    const body = JSON.parse(request.data);
    requests.push(body);
    const data = body.url ? {file_info: 'uploaded'} : {};
    return {data, status: 200, headers: {}, config: request};
  };
  const sender = createQqRssSender(bot, async () => ({url, bytes: png}));
  const signal = new AbortController().signal;
  await sender('group', {type: 'image', url}, signal);
  assert.deepEqual(requests, [
    {file_type: 1, srv_send_msg: false, file_data: png.toString('base64')},
    {file_type: 1, srv_send_msg: false, url},
    {msg_type: 7, media: {file_info: 'uploaded'}}
  ]);
  await assert.rejects(sender('group', {type: 'image', url, trustedOrigin: 'https://publisher.example'}, signal),
    /qq_media_upload_failed/);
  assert.deepEqual(requests.slice(3), [{file_type: 1, srv_send_msg: false, file_data: png.toString('base64')}]);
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
  await runRssSource(source, dir, async (_group, message) => sent.push(message), signal);
  assert.deepEqual(sent.map(m => m.type), ['text','image']);
  assert.equal(sent[0].text, 'First line Second line\n来源：趣闻集');
  const statePath = join(dir, 'rss', 'source-jokes.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(state.records[0].item.imageUrls.length, 8);
  const reply = await readNews('humor', [source], dir);
  assert.equal(reply.message, '今日趣闻 · 最近 7 天\n\n1 / News with media\nhttps://publisher.example/articles/1');

  delete topic.push.images;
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
