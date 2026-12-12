import {readFileSync} from 'node:fs';
import {httpUrl} from './http.js';
import {readTemplate} from './template.js';

export type RssSource = {
  id: string;
  name: string;
  url: string;
  format: 'feed' | 'steam-specials';
  enabled: boolean;
  category: string;
  topicName: string;
  llmSummary: boolean;
  queryTemplate: string;
  pushTemplate?: string;
  targetGroups: string[];
  pushLimit: number;
  imageLimit: number;
  trustedOrigin?: string;
};

function object(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(path + ' 必须为对象');
  return value as Record<string, unknown>;
}

function text(value: unknown, path: string) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 100) throw new Error(path + ' 无效');
  return value.trim();
}

function uniqueId(value: unknown, ids: Set<string>, path: string) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value) || ids.has(value)) throw new Error(path + ' 无效或重复');
  ids.add(value);
  return value;
}

function integer(value: unknown, fallback: number, min: number, max: number, path: string) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new Error(path + ' 无效');
  return value;
}

export function readRssSources(path: string | URL): RssSource[] {
  let input: unknown;
  try {
    input = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('无法读取或解析 JSON');
  }
  const ids = new Set<string>();
  type Presentation = Pick<RssSource, 'category' | 'topicName' | 'llmSummary' | 'queryTemplate' | 'pushTemplate' | 'imageLimit'>;
  function source(row: Record<string, unknown>, where: string, presentation: Presentation, format: unknown): RssSource {
    const id = uniqueId(row.id, ids, where + '.id');
    const at = where + '(' + id + ')';
    const url = httpUrl(row.url);
    if (!url || url.hash) throw new Error(at + '.url 无效');
    if (format !== 'feed' && format !== 'steam-specials') throw new Error(at + '.type 无效');
    const enabled = row.enabled === undefined ? true : row.enabled;
    if (typeof enabled !== 'boolean') throw new Error(at + '.enabled 无效');
    if (row.allowPrivateOrigin !== undefined && typeof row.allowPrivateOrigin !== 'boolean') throw new Error(at + '.allowPrivateOrigin 无效');
    const groups = row.targetGroups === undefined ? [] : row.targetGroups;
    if (!Array.isArray(groups) || groups.some(g => typeof g !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(g))) {
      throw new Error(at + '.targetGroups 无效');
    }
    return {...presentation, id, name: text(row.name, at + '.name'), url: url.href, format, enabled,
      targetGroups: [...new Set<string>(groups)], trustedOrigin: row.allowPrivateOrigin ? url.origin : undefined,
      pushLimit: integer(row.pushLimit, 3, 1, 20, at + '.pushLimit')};
  }

  if (Array.isArray(input)) {
    return input.map((value, i) => {
      const at = 'sources[' + i + ']';
      const row = object(value, at);
      const category = text(row.category, at + '.category');
      return source(row, at, {category, topicName: category, llmSummary: false, queryTemplate: readTemplate(undefined, 'query', at),
        imageLimit: integer(row.imageLimit, 3, 0, 10, at + '.imageLimit')
      }, row.format ?? 'feed');
    });
  }
  const {topics} = object(input, 'RSS');
  if (!Array.isArray(topics)) throw new Error('topics 必须为数组');
  const topicIds = new Set<string>();
  return topics.flatMap((value, i) => {
    const where = 'topics[' + i + ']';
    const topic = object(value, where);
    const category = uniqueId(topic.id, topicIds, where + '.id');
    const at = where + '(' + category + ')';
    const query = object(topic.query === undefined ? {} : topic.query, at + '.query');
    const push = object(topic.push === undefined ? {} : topic.push, at + '.push');
    const images = push.images === undefined ? 'first' : push.images;
    if (images !== 'none' && images !== 'first' && images !== 'all') throw new Error(at + '.push.images 无效');
    const maxImages = integer(push.maxImages, 3, 0, 10, at + '.push.maxImages');
    const llmSummary = topic.llmSummary === undefined ? false : topic.llmSummary;
    if (typeof llmSummary !== 'boolean') throw new Error(at + '.llmSummary 无效');
    const presentation = {category, llmSummary, topicName: text(topic.name, at + '.name'),
      imageLimit: images === 'none' ? 0 : images === 'first' ? Math.min(1, maxImages) : maxImages,
      queryTemplate: readTemplate(query.template, 'query', at + '.query.template'),
      pushTemplate: readTemplate(push.template, 'push', at + '.push.template')};
    if (!Array.isArray(topic.sources)) throw new Error(at + '.sources 必须为数组');
    return topic.sources.map((value, index) => {
      const path = at + '.sources[' + index + ']';
      const row = object(value, path);
      return source(row, path, presentation, row.type === undefined ? 'feed' : row.type);
    });
  });
}

export function loadRssSources(path: string | undefined) {
  if (!path) return [];
  try {
    return readRssSources(path);
  } catch (error) {
    console.error(JSON.stringify({stage: 'rss_config_failed', path, reason: error instanceof Error ? error.message : '配置无效'}));
    return [];
  }
}
