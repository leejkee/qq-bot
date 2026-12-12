import {createHash, randomUUID} from 'node:crypto';
import {mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {RssSource} from './config.js';
import type {RssItem} from './parser.js';

export type RssDelivery = {
  groupId: string;
  nextPart: number;
  imageAttempts: number;
  lastAttempt?: number;
};

export type RssRecord = {
  sourceId: string;
  item: RssItem;
  collectedAt: string;
  imageCount: number;
  deliveries: RssDelivery[];
};

const topicLimit = 14;

function articleTime(record: RssRecord) {
  return Date.parse(record.item.publishedAt ?? record.collectedAt);
}

function trimTopic(records: RssRecord[]) {
  records.sort((a, b) => articleTime(a) - articleTime(b));
  if (records.length > topicLimit) records.splice(0, records.length - topicLimit);
}

type State = {records: RssRecord[]; lastKeys?: Record<string, string[]>};

async function readState(path: string, version: number): Promise<State | undefined> {
  try {
    const state = JSON.parse(await readFile(path, 'utf8'));
    if (state?.version !== version || !Array.isArray(state.records)) throw new Error('invalid_rss_state');
    return state;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function openRssStore(dataDir: string, sources: RssSource[]) {
  const topic = sources[0].category.toLowerCase();
  if (sources.some(s => s.category.toLowerCase() !== topic)) throw new Error('mixed_rss_topics');
  // Legacy category names may contain arbitrary characters, including path separators.
  const id = /^[a-z0-9][a-z0-9_-]{0,63}$/.test(topic) ? topic : '~' + createHash('sha256').update(topic).digest('hex');
  const directory = join(dataDir, 'rss');
  await mkdir(directory, {recursive: true, mode: 0o700});
  const path = join(directory, 'topic-' + id + '.json');
  const current = await readState(path, 2);
  const records = current?.records ?? [];
  // Keep only identifiers from the last successful fetch, never evicted article bodies.
  // Otherwise a long undated feed can keep reintroducing its evicted tail on every poll.
  const lastKeys = new Map<string, string[]>();
  for (const {id} of sources) {
    const keys = current?.lastKeys?.[id];
    if (Array.isArray(keys)) lastKeys.set(id, keys);
  }
  if (!current) {
    // Only the polling job writes the migrated state. Queries cannot overwrite a concurrent collection.
    for (const source of sources) {
      const legacy = await readState(join(directory, 'source-' + source.id + '.json'), 1);
      if (!legacy) continue;
      for (const record of legacy.records) {
        record.sourceId = source.id;
        record.collectedAt ??= record.item.publishedAt ?? new Date(0).toISOString();
        records.push(record);
      }
      trimTopic(records);
    }
  }
  trimTopic(records);
  return {
    records,
    collect(source: RssSource, items: RssItem[], collectedAt: string) {
      const previous = new Set(lastKeys.get(source.id));
      lastKeys.set(source.id, items.map(item => item.key));
      addRssItems(records, items.filter(item => !previous.has(item.key)), source, collectedAt);
    },
    async save() {
      trimTopic(records);
      const temporary = join(directory, '.' + randomUUID() + '.tmp');
      try {
        await writeFile(temporary, JSON.stringify({version: 2, records, lastKeys: Object.fromEntries(lastKeys)}), {flag: 'wx', mode: 0o600, flush: true});
        await rename(temporary, path);
      } finally {
        await rm(temporary, {force: true});
      }
    }
  };
}

export function addRssItems(records: RssRecord[], items: RssItem[], source: RssSource, collectedAt = new Date().toISOString()) {
  const keys = new Set(records.filter(r => r.sourceId === source.id).map(r => r.item.key));
  const links = new Set(records.map(r => r.item.link).filter(Boolean));
  const fresh: RssRecord[] = [];
  for (const item of items) {
    if (keys.has(item.key) || (source.format !== 'steam-specials' && item.link && links.has(item.link))) continue;
    keys.add(item.key);
    if (item.link) links.add(item.link);
    fresh.push({
      sourceId: source.id, item, collectedAt, imageCount: Math.min(item.imageUrls.length, source.imageLimit),
      deliveries: source.targetGroups.map(groupId => ({groupId, nextPart: 0, imageAttempts: 0}))
    });
  }
  // Feeds usually list newest first. Stable sorting preserves that preference for tied dates.
  for (const record of fresh.reverse()) records.push(record);
  trimTopic(records);
  return fresh.filter(record => records.includes(record)).length;
}
