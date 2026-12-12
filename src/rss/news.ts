import type {RssMessage} from './service.js';
import type {RssSource} from './config.js';
import {openRssStore, type RssRecord} from './store.js';
import {renderRssText} from './template.js';

export async function readNews(topic: string, sources: RssSource[], dataDir: string) {
  const group = sources.filter(s => s.category.toLowerCase() === topic);
  const enabled = new Map(group.filter(s => s.enabled).map(s => [s.id, s]));
  if (!enabled.size) return {kind: 'empty'} as const;
  let records: RssRecord[];
  try {
    records = (await openRssStore(dataDir, group)).records;
  } catch {
    return {kind: 'unavailable'} as const;
  }
  const now = Date.now();
  const cutoff = now - 7 * 86_400_000;
  const rows = records.flatMap(({item, sourceId, collectedAt}) => {
    const source = enabled.get(sourceId);
    const date = Date.parse(item.publishedAt ?? collectedAt);
    if (!source || !(date >= cutoff && date <= now) || (item.expiresAt && Date.parse(item.expiresAt) <= now)) return [];
    return [{item, source, date}];
  }).sort((a, b) => b.date - a.date);
  const seen = new Set<string>();
  const articles: RssMessage[] = [];
  for (const {item, source} of rows) {
    const key = item.link ?? (source.id + ':' + item.key);
    if (seen.has(key)) continue;
    seen.add(key);
    articles.push({
      text: renderRssText(source.queryTemplate, item, source, articles.length + 1),
      link: item.link, media: item.media, imageUrls: item.imageUrls ?? [], imageLimit: 1,
      trustedOrigin: source.trustedOrigin
    });
    if (articles.length === 5) break;
  }
  if (!articles.length) return {kind: 'empty'} as const;
  return {kind: 'ok', heading: rows[0].source.topicName + ' · 最近 7 天', articles} as const;
}
