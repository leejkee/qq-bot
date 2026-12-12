import type {RssSource} from './config.js';
import type {RssItem} from './parser.js';

export const defaultQueryTemplate = '{index}. [{source}] {title}\n{link}';
export const defaultPushTemplate = '{title}\n{summary}\n来源：{source}\n{link}';
const fields = ['title', 'summary', 'source', 'author', 'publishedAt', 'link'];

export function readTemplate(input: unknown, kind: 'query' | 'push', location: string) {
  const template = input === undefined ? (kind === 'query' ? defaultQueryTemplate : defaultPushTemplate) : input;
  if (typeof template !== 'string' || !template.trim() || template.length > 1000) throw new Error(location + ' 无效');
  const allowed = kind === 'query' ? [...fields, 'index'] : fields;
  const literal = template.replace(/\{([^{}]*)\}/g, (_, field: string) => {
    if (!allowed.includes(field)) throw new Error(location + ' 包含不支持的占位符');
    return '';
  });
  if (/[{}]/.test(literal)) throw new Error(location + ' 的占位符括号不匹配');
  return template;
}

export function renderRssText(template: string, item: RssItem, source: RssSource, index?: number) {
  const clean = (s: string | undefined, limit: number) =>
    Array.from((s ?? '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim()).slice(0, limit).join('');
  const values: Record<string, string> = {
    title: clean((source.llmSummary && item.zhTitle) || item.title || item.text || source.name, 150), summary: clean(item.text, 350),
    source: clean(source.name, 100), author: clean(item.author, 75), publishedAt: item.publishedAt ?? '',
    link: item.link ?? '', index: String(index ?? '')
  };
  const lines = template.split(/\r?\n/).flatMap(line => {
    const tokens = [...line.matchAll(/\{(\w+)\}/g)];
    if (tokens.length && tokens.every(([, field]) => !values[field])) return [];
    return line.replace(/\{(\w+)\}/g, (_, field: string) => values[field]);
  });
  return lines.join('\n').trim() || values.title;
}
