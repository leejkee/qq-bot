import {parseSteamSpecials} from './steam.js';
import {setTimeout as delay} from 'node:timers/promises';
import type {RssSource} from './config.js';
import {downloadResource} from './http.js';
import {parseRss, type RssItem} from './parser.js';
import {addRssItems, openRssStore, type RssRecord} from './store.js';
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
  if (source.pushTemplate) return renderRssText(source.pushTemplate, item, source.name);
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

export async function runRssSource(source: RssSource, dataDir: string, send: RssSender, signal: AbortSignal) {
  const store = await openRssStore(dataDir, source.id);
  let items: RssItem[] | undefined;
  try {
    items = await collect(source, signal);
  } catch (error) {
    if (signal.aborted) return;
    log('rss_collect_failed', source, {reason: error instanceof Error && error.message === 'invalid_feed'
      ? 'invalid_feed' : 'fetch_failed'});
  }
  if (items) {
    const added = addRssItems(store.records, items, source);
    if (added) await store.save();
    log('rss_collected', source, {received: items.length, added});
  }
  await publish(source, store.records, store.save, send, signal);
}

export function startRssPolling(sources: RssSource[], dataDir: string, send: RssSender) {
  const controller = new AbortController();
  const {signal} = controller;
  const jobs = sources.filter(source => source.enabled).map(async source => {
    while (!signal.aborted) {
      try {
        await runRssSource(source, dataDir, send, signal);
      } catch {
        if (!signal.aborted) log('rss_poll_failed', source);
      }
      await delay(source.pollMinutes * 60_000, undefined, {signal, ref: false}).catch(() => {});
    }
  });
  return async () => {
    controller.abort();
    await Promise.allSettled(jobs);
  };
}
