import type {GroupBot} from './groups.js';
import {MarkdownRejected} from './qq-reply-format.js';
import {publicRssUrl} from './rss/http.js';
import type {RssMessage, RssSender} from './rss/service.js';

export function isRssImageRejection(code: unknown) {
  return code === 304010 || code === 40034141 || code === 503018;
}

function escapeText(text: string) {
  // QQ interprets backslash-escaped square brackets as display math.
  return text.replace(/[<>]/g, '').replace(/\[/g, '【').replace(/\]/g, '】')
    .replace(/^([0-9]+)\. /gm, '$1、').replace(/[\\*_`~#!|]/g, '\\$&');
}

function imageSize(article: RssMessage, url: string) {
  const attrs = article.media?.find(entry => entry.url === url)?.attributes;
  const width = Number(attrs?.width);
  const height = Number(attrs?.height);
  const valid = (n: number) => Number.isInteger(n) && n > 0 && n <= 16384;
  return valid(width) && valid(height) ? '#' + width + 'px #' + height + 'px' : '#640px #360px';
}

function destination(url: string) {
  return url.replace(/\(/g, '%28').replace(/\)/g, '%29');
}

function render(articles: RssMessage[], heading?: string) {
  const seen = new Set<string>();
  const blocks = articles.map(article => {
    const {text, link, trustedOrigin} = article;
    const url = link && publicRssUrl(link, trustedOrigin);
    const body = url && link ? text.split(link).map(escapeText).join('[阅读原文](' + destination(url) + ')')
      : escapeText(text);
    const images: string[] = [];
    for (const raw of article.imageUrls) {
      if (images.length >= article.imageLimit) break;
      const image = publicRssUrl(raw, trustedOrigin);
      if (!image?.startsWith('https://') || seen.has(image)) continue;
      seen.add(image);
      images.push('![配图 ' + imageSize(article, raw) + '](' + destination(image) + ')');
    }
    return {body, images};
  });
  const prefix = heading ? '## ' + escapeText(heading) + '\n\n' : '';
  return {
    plain: [heading, ...articles.map(a => a.text)].filter(Boolean).join('\n\n'),
    withImages: seen.size > 0,
    markdown: (images: boolean) => prefix + blocks.map(block =>
      [block.body, ...(images ? block.images : [])].join('\n\n')).join('\n\n***\n\n')
  };
}

export async function sendRssNews(
  bot: GroupBot, groupId: string, articles: RssMessage[], signal?: AbortSignal,
  reply?: {heading: string; messageId: string}
) {
  const reference = reply ? {msg_id: reply.messageId, msg_seq: 1} : {};
  const content = render(articles, reply?.heading);
  let images = content.withImages;
  for (;;) {
    try {
      return await bot.postGroupMessage(groupId, {...reference, msg_type: 2, markdown: {
        content: content.markdown(images), ...(images ? {force_verify_image_resource: true} : {})
      }}, signal);
    } catch (error) {
      if (!(error instanceof MarkdownRejected)) throw error;
      if (error.code === 503016) {
        const lines = articles.map(a => a.link ? a.text.replaceAll(a.link, '') : a.text)
          .map(line => line.replace(/https?:\/\/\S+/gi, '').trim()).filter(Boolean);
        if (!lines.length) throw error;
        console.info(JSON.stringify({stage: 'rss_markdown_fallback', qq_code: error.code, fallback: 'without_links'}));
        return bot.postGroupMessage(groupId, {...reference, msg_type: 0,
          content: [reply?.heading, ...lines].filter(Boolean).join('\n\n')}, signal);
      }
      const imageError = isRssImageRejection(error.code);
      if (imageError && !images) throw error;
      console.info(JSON.stringify({stage: 'rss_markdown_fallback', qq_code: error.code,
        fallback: imageError ? 'without_images' : 'text'}));
      if (!imageError) return bot.postGroupMessage(groupId, {...reference, msg_type: 0, content: content.plain}, signal);
      images = false;
    }
  }
}

export function createQqRssSender(bot: GroupBot): RssSender {
  return (groupId, message, signal) => sendRssNews(bot, groupId, [message], signal);
}
