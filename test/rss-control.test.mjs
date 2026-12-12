import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import {startRssPolling} from '../src/rss/service.ts';
import {createCollectServer} from '../src/rss/control.ts';
import {openRssStore} from '../src/rss/store.ts';

async function setup(t, handler) {
  const dir = await mkdtemp(join(tmpdir(), 'rss-cli-'));
  const feed = createServer(handler);
  feed.listen(0, '127.0.0.1');
  await once(feed, 'listening');
  t.after(async () => {
    feed.close();
    feed.closeAllConnections();
    await rm(dir, {recursive:true, force:true});
  });
  const origin = 'http://127.0.0.1:' + feed.address().port;
  function source(id) {
    return {id, name:id, category:id, enabled:true, url:origin+'/'+id, trustedOrigin:origin,
      targetGroups:['group'], imageLimit:0, pushLimit:3, format:'feed', llmSummary:true};
  }
  return {dir, source};
}

const xml = '<rss version="2.0"><channel><title>Test</title><item><title>Story</title></item></channel></rss>';
const complete = async () => '{"titles":[{"id":0,"title":"新闻"}]}';

test('collect CLI targets one or all topics without sending, reports errors and persists summaries', async t => {
  const hits = [], sent = [];
  const {dir,source} = await setup(t, (req,res) => {
    hits.push(req.url);
    if (req.url === '/broken') res.writeHead(403).end();
    else res.end(xml);
  });
  const group = [source('ai'),source('broken'),{...source('off'),enabled:false}];
  const rss = startRssPolling(group,dir,async (...args)=>sent.push(args),complete);
  const socket = join(dir,'control.sock');
  const server = createCollectServer(rss.collect);
  server.listen(socket);
  await once(server,'listening');
  t.after(async () => { server.close(); await rss.stop(); });
  const run = (...args) => promisify(execFile)('bash',['deploy/start.sh','collect',...args],
    {env:{PATH:process.env.PATH,QQBOT_COLLECT_SOCKET:socket}, timeout:5000});
  await assert.rejects(run('off'), e => e.stdout.includes('可用主题'));
  await assert.rejects(run('ai','broken'), {code:2});
  assert.deepEqual(hits,[]);
  assert.match((await run('AI')).stdout,/新增 1/);
  assert.deepEqual(hits,['/ai']);
  await assert.rejects(run(), e => e.stdout.includes('失败来源 broken') && e.stdout.includes('新增 0'));
  assert.deepEqual(hits.sort(), ['/ai','/ai','/broken']);
  const {records} = await openRssStore(dir,[group[0]]);
  assert.equal(records[0].item.zhTitle,'新闻');
  assert.equal(records[0].deliveries[0].nextPart,0);
  assert.deepEqual(sent,[]);
});

test('overlapping manual calls reject duplicate work and shutdown cancels the active fetch', async t => {
  let started;
  const reached = new Promise(resolve => { started = resolve; });
  const {dir,source} = await setup(t, () => started());
  const rss = startRssPolling([source('ai')],dir,async()=>{},complete);
  const first = rss.collect('ai');
  await reached;
  assert.equal((await rss.collect()).status,409);
  await rss.stop();
  assert.notEqual((await first).status,200);
  assert.equal((await rss.collect()).status,503);
});

test('a scheduled tick during a manual run reuses the download and delivers once', async t => {
  let hits = 0;
  const {dir,source} = await setup(t, (_req,res) => { hits++; res.end(xml); });
  const sent = [];
  // Start just before Beijing noon, then give the next timer the real wall clock.
  const now = t.mock.method(Date,'now',()=>Date.parse('2026-12-12T03:59:59.999Z'));
  const rss = startRssPolling([source('ai')],dir,async (_,message)=>sent.push(message), complete);
  now.mock.restore();
  t.after(() => rss.stop());
  const result = await rss.collect('ai');
  assert.equal(result.status,200);
  assert.equal(hits,1);
  assert.equal(sent.length,1);
});
