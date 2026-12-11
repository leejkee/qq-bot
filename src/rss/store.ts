import {randomUUID} from 'node:crypto';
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

export type RssRecord = {item: RssItem; collectedAt?: string; imageCount: number; deliveries: RssDelivery[]};
type RssState = {version: 1; records: RssRecord[]};

export async function openRssStore(dataDir: string, sourceId: string) {
  const directory = join(dataDir, 'rss');
  await mkdir(directory, {recursive: true, mode: 0o700});
  const path = join(directory, 'source-' + sourceId + '.json');
  let state: RssState;
  try {
    state = JSON.parse(await readFile(path, 'utf8'));
    if (state?.version !== 1 || !Array.isArray(state.records)) throw new Error('invalid_rss_state');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    state = {version: 1, records: []};
  }

  return {
    records: state.records,
    async save() {
      const temporary = join(directory, '.' + sourceId + '-' + randomUUID() + '.tmp');
      try {
        await writeFile(temporary, JSON.stringify(state), {flag: 'wx', mode: 0o600, flush: true});
        await rename(temporary, path);
      } finally {
        await rm(temporary, {force: true});
      }
    }
  };
}

export function addRssItems(records: RssRecord[], items: RssItem[], source: RssSource) {
  const keys = new Set(records.map(({item}) => item.key));
  const links = new Set(records.map(({item}) => item.link).filter(Boolean));
  const fresh: RssItem[] = [];
  for (const item of items) {
    if (keys.has(item.key) || (source.format !== 'steam-specials' && item.link && links.has(item.link))) continue;
    keys.add(item.key);
    if (item.link) links.add(item.link);
    fresh.push(item);
  }
  // Preserve the first copy of each entry, then queue older entries first.
  for (const item of fresh.reverse().sort((a, b) => (a.publishedAt ?? '').localeCompare(b.publishedAt ?? ''))) {
    records.push({
      item, collectedAt: new Date().toISOString(), imageCount: Math.min(item.imageUrls.length, source.imageLimit),
      deliveries: source.targetGroups.map(groupId => ({groupId, nextPart: 0, imageAttempts: 0}))
    });
  }
  return fresh.length;
}
