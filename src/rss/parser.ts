import {createHash} from 'node:crypto';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {load} from 'cheerio';
import FeedParser from 'feedparser';
import {httpUrl} from './http.js';

export type RssMedia = {
  url: string;
  image: boolean;
  type?: string;
  length?: string;
  attributes?: Record<string, string>;
};

export type RssItem = {
  key: string;
  guid?: string;
  title: string;
  zhTitle?: string;
  text: string;
  html: string;
  summaryHtml?: string;
  link?: string;
  author?: string;
  publishedAt?: string;
  expiresAt?: string;
  imageUrls: string[];
  media: RssMedia[];
};

function string(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function nodes(value: unknown) {
  return Array.isArray(value) ? value.map(object) : [object(value)];
}

function elementText(value: unknown) {
  return string(value) ?? string(object(value)['#']);
}

function imagePath(url: URL) {
  return /\.(?:png|jpe?g|gif|webp|avif|bmp)(?:$)/i.test(url.pathname);
}

function normalize(article: FeedParser.Item, feedUrl: string): RssItem | undefined {
  const link = (httpUrl(article.origlink, feedUrl) ?? httpUrl(article.link, feedUrl))?.href;
  const guid = elementText(article['rss:guid']) ?? elementText(article['atom:id']) ??
    (article.guid !== article.link ? string(article.guid) : undefined);
  const author = string(article.author);
  // In strict mode Feedparser keeps RSS's camel-case pubDate in the namespaced fields.
  const date = article.pubdate ?? article.pubDate ?? article.date ??
    new Date(elementText(article['rss:pubDate']) ?? '');
  const publishedAt = date instanceof Date && Number.isFinite(date.valueOf()) ? date.toISOString() : undefined;
  const summaryHtml = elementText(article['rss:description']) ?? elementText(article['atom:summary']) ?? string(article.summary);
  const html = elementText(article['content:encoded']) ?? elementText(article['atom:content']) ??
    summaryHtml ?? string(article.description) ?? '';
  const media = new Map<string, RssMedia>();
  function addMedia(value: unknown, type?: string, image = false, length?: string, attributes?: Record<string, string>) {
    const url = httpUrl(value, feedUrl);
    if (!url) return;
    url.hash = '';
    const previous = media.get(url.href);
    media.set(url.href, {
      url: url.href,
      image: image || Boolean(previous?.image) || Boolean(type?.toLowerCase().startsWith('image/')) ||
        (!type && imagePath(url)),
      type: type ?? previous?.type,
      length: length ?? previous?.length,
      attributes: attributes ?? previous?.attributes
    });
  }

  for (const enclosure of article.enclosures) {
    addMedia(enclosure.url, string(enclosure.type), false, string(enclosure.length));
  }
  const pendingMedia: Record<string, unknown>[] = [article];
  while (pendingMedia.length) {
    const node = pendingMedia.pop()!;
    for (const tag of ['media:content', 'media:thumbnail', 'media:group']) {
      for (const child of nodes(node[tag])) {
        const attrs = Object.fromEntries(Object.entries(object(child['@']))
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
        addMedia(attrs.url, attrs.type, tag === 'media:thumbnail' || attrs.medium === 'image',
          attrs.filesize ?? attrs.length, Object.keys(attrs).length ? attrs : undefined);
        if (Object.keys(child).length) pendingMedia.push(child);
      }
    }
  }
  addMedia(article.image?.url, undefined, true);
  const atomContent = object(object(article['atom:content'])['@']);
  addMedia(atomContent.src, string(atomContent.type));

  let text = '';
  for (const fragment of new Set([article.description || html, article.summary || summaryHtml])) {
    if (!fragment) continue;
    const $ = load(fragment, {}, false);
    $('script, style, template, iframe').remove();
    for (const img of $('img').toArray()) {
      for (const attribute of ['data-src', 'data-original', 'data-lazy-src', 'src']) {
        addMedia($(img).attr(attribute), undefined, true);
      }
    }
    if (!text) {
      $('br').replaceWith(' ');
      $('p, li, div, h1, h2, h3, blockquote').append(' ');
      text = $.root().text().replace(/\s+/gu, ' ').trim();
    }
  }
  const title = string(article.title) ?? '';
  if (!guid && !link && !title && !text && !media.size) return;
  const key = createHash('sha256').update(JSON.stringify(guid ? ['guid', guid] : link ? ['link', link] :
    ['content', title, author, publishedAt, text, [...media.keys()]])).digest('hex');
  return {
    key, guid, title, text, html, summaryHtml: summaryHtml === html ? undefined : summaryHtml,
    link, author, publishedAt, imageUrls: [...media.values()].filter(item => item.image).map(item => item.url),
    media: [...media.values()]
  };
}

export async function parseRss(xml: string, feedUrl: string): Promise<RssItem[]> {
  const items: RssItem[] = [];
  const parser = new FeedParser({feedurl: feedUrl, addmeta: false, strict: true, resume_saxerror: false});
  const read = async () => {
    for await (const article of parser) {
      const item = normalize(article, feedUrl);
      if (item) items.push(item);
    }
  };
  await Promise.all([read(), pipeline(Readable.from([xml]), parser)]);
  return items;
}
