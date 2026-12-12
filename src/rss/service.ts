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

export async function runRssTopic(group: RssSource[], dataDir: string, send: RssSender, signal: AbortSignal, complete?: RssCompletion) {
  const sources = group.filter(s => s.enabled);
  const store = await openRssStore(dataDir, group);
  const collectedAt = new Date().toISOString();
  const results = await Promise.allSettled(sources.map(source => collect(source, signal)));
  if (signal.aborted) return;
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
  if (complete && sources[0]?.llmSummary) {
    const active = new Set(sources.map(source => source.id));
    const pending = store.records.filter(r => active.has(r.sourceId) &&
      (!r.item.expiresAt || Date.parse(r.item.expiresAt) > Date.now()));
    const topic = sources[0].category;
    try {
      const stats = await summarizeNews(pending, complete, signal);
      if (stats) log(stats.updated ? 'rss_summarized' : 'rss_summary_failed', sources[0], {topic, ...stats});
    } catch {
      if (!signal.aborted) log('rss_summary_failed', sources[0], {topic});
    }
  }
  await store.save();
  if (signal.aborted) return;
  // Serialize delivery checkpoints for all sources sharing this topic file.
  for (const [index, source] of sources.entries()) {
    const records = store.records.filter(r => r.sourceId === source.id);
    const result = results[index];
    if (result.status === 'fulfilled') {
      log('rss_collected', source, {received: result.value.length, added: records.filter(r => !previous.has(r)).length});
    }
    await publish(source, records, store.save, send, signal);
  }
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
  const jobs = [...topics.values()].filter(group => group.some(s => s.enabled)).map(async group => {
    while (!signal.aborted) {
      await delay(untilNextRssRun(), undefined, {signal, ref: false}).catch(() => {});
      if (signal.aborted) return;
      try {
        await runRssTopic(group, dataDir, send, signal, complete);
      } catch {
        if (!signal.aborted) log('rss_poll_failed', group[0], {topic: group[0].category});
      }
    }
  });
  return async () => {
    controller.abort();
    await Promise.allSettled(jobs);
  };
}
