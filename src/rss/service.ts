import {summarizeNews, type RssCompletion} from './summary.js';
import {parseSteamSpecials} from './steam.js';
import {setTimeout as delay} from 'node:timers/promises';
import type {RssSource} from './config.js';
import {downloadResource, RssHttpError} from './http.js';
import {parseRss, type RssItem} from './parser.js';
import {openRssStore, type RssRecord} from './store.js';
import {renderRssText} from './template.js';

export type RssMessage = {type: 'text'; text: string} | {type: 'image'; url: string; trustedOrigin?: string};
export type RssSender = (groupId: string, message: RssMessage, signal: AbortSignal) => Promise<unknown>;

function log(stage: string, source: RssSource, details: Record<string, string | number> = {}) {
  console.info(JSON.stringify({timestamp: new Date().toISOString(), stage, source_id: source.id, ...details}));
}

function cleanText(text: string) {
  return text.replace(/[<>]/g, '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
}

function messageText(source: RssSource, item: RssItem) {
  if (source.pushTemplate) return renderRssText(source.pushTemplate, item, source);
  return [
    `[${cleanText(source.category)}] ${cleanText(item.title || source.name).slice(0, 150)}`,
    cleanText(item.text).slice(0, 350),
    `来源：${cleanText(source.name)}${item.author ? ' · ' + cleanText(item.author).slice(0, 75) : ''}`,
    item.link ?? '',
  ].filter(Boolean).join('\n');
}

async function collect(source: RssSource, signal: AbortSignal) {
  const {bytes, url, contentType} = await downloadResource(source.url, 2 * 1024 * 1024, signal, source.trustedOrigin);
  try {
    if (source.format === 'steam-specials') return parseSteamSpecials(bytes);
    const declaration = bytes.toString('ascii', 0, 256).match(/^\s*<\?xml\s[^?]*\bencoding\s*=\s*['"]([^'"]+)['"]/i);
    const charset = contentType?.match(/;\s*charset\s*=\s*["']?([^;"'\s]+)/i);
    const bom = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : undefined;
    const xml = new TextDecoder(bom ?? charset?.[1] ?? declaration?.[1] ?? 'utf-8', {fatal: true}).decode(bytes);
    return await parseRss(xml, url);
  } catch {
    throw new Error('invalid_feed');
  }
}

async function publish(
  source: RssSource, records: RssRecord[], save: () => Promise<void>, send: RssSender, signal: AbortSignal
) {
  for (const groupId of source.targetGroups) {
    const pending = records.flatMap(record => {
      if (record.item.expiresAt && Date.parse(record.item.expiresAt) <= Date.now()) return [];
      const delivery = record.deliveries.find(item => item.groupId === groupId);
      return delivery && delivery.nextPart <= record.imageCount ? [{record, delivery}] : [];
    });
    pending.sort((a, b) => (a.delivery.lastAttempt ?? 0) - (b.delivery.lastAttempt ?? 0));
    for (const {record, delivery} of pending.slice(0, source.pushLimit)) {
      delivery.lastAttempt = Date.now();
      while (delivery.nextPart <= record.imageCount) {
        signal.throwIfAborted();
        const message: RssMessage = delivery.nextPart === 0 ? {type: 'text', text: messageText(source, record.item)}
          : {type: 'image', url: record.item.imageUrls[delivery.nextPart - 1], trustedOrigin: source.trustedOrigin};
        try {
          await send(groupId, message, signal);
        } catch {
          if (signal.aborted) throw signal.reason;
          if (message.type === 'image') delivery.imageAttempts++;
          const skip = message.type === 'image' && delivery.imageAttempts >= 3;
          log(skip ? 'rss_image_skipped' : 'rss_push_failed', source, {part: message.type});
          if (!skip) {
            await save();
            break;
          }
        }
        delivery.nextPart++;
        delivery.imageAttempts = 0;
        await save();
        if (delivery.nextPart > record.imageCount) log('rss_pushed', source);
      }
    }
  }
}

export async function runRssTopic(
  group: RssSource[], dataDir: string, send: RssSender, signal: AbortSignal,
  complete?: RssCompletion, shouldDeliver = () => true
) {
  const sources = group.filter(s => s.enabled);
  const store = await openRssStore(dataDir, group);
  const collectedAt = new Date().toISOString();
  const results = await Promise.allSettled(sources.map(source => collect(source, signal)));
  signal.throwIfAborted();
  const previous = new Set(store.records);
  for (const [index, result] of results.entries()) {
    const source = sources[index];
    if (result.status === 'rejected') {
      const error = result.reason;
      log('rss_collect_failed', source, error instanceof RssHttpError
        ? {reason: 'http_error', http_status: error.status}
        : {reason: error?.message === 'invalid_feed' ? 'invalid_feed' : 'fetch_failed'});
      continue;
    }
    store.collect(source, result.value, collectedAt);
  }
  let summaryFailed = false;
  if (complete && sources[0]?.llmSummary) {
    const active = new Set(sources.map(source => source.id));
    const pending = store.records.filter(r => active.has(r.sourceId) &&
      (!r.item.expiresAt || Date.parse(r.item.expiresAt) > Date.now()));
    const topic = sources[0].category;
    try {
      const stats = await summarizeNews(pending, complete, signal);
      summaryFailed = !!stats && stats.updated < stats.requested;
      if (stats) log(stats.updated ? 'rss_summarized' : 'rss_summary_failed', sources[0], {topic, ...stats});
    } catch {
      summaryFailed = true;
      if (!signal.aborted) log('rss_summary_failed', sources[0], {topic});
    }
  }
  await store.save();
  signal.throwIfAborted();
  const failed: string[] = [];
  for (const [index, source] of sources.entries()) {
    const records = store.records.filter(r => r.sourceId === source.id);
    const result = results[index];
    if (result.status === 'fulfilled') {
      log('rss_collected', source, {received: result.value.length, added: records.filter(r => !previous.has(r)).length});
    } else failed.push(source.id);
  }
  const report = {
    topic: sources[0].category, sources: sources.length, failed, summaryFailed,
    added: store.records.filter(r => !previous.has(r)).length, cached: store.records.length
  };
  if (shouldDeliver()) {
    for (const source of sources) {
      await publish(source, store.records.filter(r => r.sourceId === source.id), store.save, send, signal);
    }
  }
  return report;
}

// Beijing time is UTC+8. Recalculate from wall time after each run to avoid drift.
function untilNextRssRun() {
  const hour = 3_600_000;
  const halfDay = 12 * hour;
  return halfDay - (Date.now() + 8 * hour) % halfDay;
}

export function startRssPolling(sources: RssSource[], dataDir: string, send: RssSender, complete: RssCompletion) {
  const controller = new AbortController();
  const {signal} = controller;
  const topics = new Map<string, RssSource[]>();
  for (const source of sources) {
    const topic = source.category.toLowerCase();
    if (!topics.has(topic)) topics.set(topic, []);
    topics.get(topic)!.push(source);
  }
  for (const [id, group] of topics) {
    if (!group.some(source => source.enabled)) topics.delete(id);
  }

  type Report = Awaited<ReturnType<typeof runRssTopic>>;
  const active = new Map<string, Promise<Report>>();
  const scheduled = new Set<string>();
  function run(id: string, timer: boolean) {
    // A timer arriving during manual collection takes over delivery for that same batch.
    if (timer) scheduled.add(id);
    const running = active.get(id);
    if (running) return running;
    const group = topics.get(id)!;
    const job = runRssTopic(group, dataDir, send, signal, complete, () => scheduled.has(id)).finally(() => {
      scheduled.delete(id);
      active.delete(id);
    });
    active.set(id, job);
    return job;
  }

  const jobs = [...topics].map(async ([id, group]) => {
    while (!signal.aborted) {
      await delay(untilNextRssRun(), undefined, {signal, ref: false}).catch(() => {});
      if (signal.aborted) return;
      try {
        await run(id, true);
      } catch {
        if (!signal.aborted) log('rss_poll_failed', group[0], {topic: id});
      }
    }
  });

  return {
    async collect(topic?: string) {
      if (signal.aborted) return {status: 503, message: '服务正在停止'};
      if (!topics.size) return {status: 409, message: '没有启用的 RSS 主题'};
      if (topic && !topics.has(topic)) return {status: 404, message: '可用主题 ' + [...topics.keys()].join(', ')};
      const ids = topic ? [topic] : [...topics.keys()];
      const busy = ids.filter(id => active.has(id));
      if (busy.length) return {status: 409, message: '正在采集 ' + busy.join(', ')};
      const results = await Promise.allSettled(ids.map(id => run(id, false)));
      const lines = results.map((result, index) => {
        if (result.status === 'rejected') return ids[index] + ' 采集失败或已中止';
        const r = result.value;
        return r.topic + ' 来源成功 ' + (r.sources - r.failed.length) + '/' + r.sources +
          '，新增 ' + r.added + '，缓存 ' + r.cached +
          (r.failed.length ? '，失败来源 ' + r.failed.join(', ') : '') +
          (r.summaryFailed ? '，部分中文标题未生成' : '');
      });
      const failed = results.some(r => r.status === 'rejected' || r.value.failed.length || r.value.summaryFailed);
      return {status: failed ? 502 : 200, message: lines.join('\n')};
    },
    async stop() {
      controller.abort();
      await Promise.allSettled([...jobs, ...active.values()]);
    }
  };
}
