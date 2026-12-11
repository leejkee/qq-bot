import type {RssSource} from './config.js';
import {openRssStore} from './store.js';
import {renderRssText} from './template.js';

export async function readNews(topic: string, sources: RssSource[], dataDir: string) {
  const now = Date.now();
  const cutoff = now - 7 * 86_400_000;
  const results = await Promise.allSettled(sources.filter(s => s.enabled && s.category.toLowerCase() === topic).map(async source => {
    const {records} = await openRssStore(dataDir, source.id);
    return records.flatMap(({item, collectedAt}) => {
      const date = Date.parse(item.publishedAt ?? collectedAt ?? '');
      if (!(date >= cutoff && date <= now) || (item.expiresAt && Date.parse(item.expiresAt) <= now)) return [];
      return [{item, source, date}];
    });
  }));
  const rows = results.flatMap(result => result.status === 'fulfilled' ? result.value : []).sort((a, b) => b.date - a.date);
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const {item, source} of rows) {
    const key = item.link ?? (source.id + ':' + item.key);
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(renderRssText(source.queryTemplate, item, source.name, lines.length + 1));
    if (lines.length === 5) break;
  }
  if (!lines.length) return {kind: results.some(r => r.status === 'rejected') ? 'unavailable' : 'empty'} as const;
  return {kind: 'ok', message: [rows[0].source.topicName + ' · 最近 7 天', ...lines].join('\n\n')} as const;
}
