import type {GroupBot} from './groups.js';
import {MarkdownRejected} from './qq-reply-format.js';
import {publicRssUrl} from './rss/http.js';
import type {RssMessage, RssSender} from './rss/service.js';

function escapeText(text: string) {
  return text.replace(/[<>]/g, '').replace(/[\\*_`~\[\]#!|]/g, '\\$&');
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
      if (!image || seen.has(image)) continue;
      seen.add(image);
      images.push('![配图](' + destination(image) + ')');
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
      const imageError = error.code === 304010 || error.code === 503018;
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
