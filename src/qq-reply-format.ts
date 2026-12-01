export type ReplyFormat = 'markdown' | 'text';

const markdownPrompt = '你的回答将在 QQ 聊天客户端中展示。请使用简洁、易读的 Markdown 排版，优先使用一级或二级标题、加粗、有序列表、无序列表及普通段落。避免过深的列表嵌套。请用普通文本表示代码和数学表达式，暂时避免行内代码、代码块、表格与 LaTeX。不要为了排版而删减必要的技术信息。';

export function formatSystemPrompt(prompt: string | undefined, format: ReplyFormat) {
  return format === 'markdown' ? [prompt, markdownPrompt].filter(Boolean).join('\n\n') : prompt;
}

export function groupReplyBody(content: string, format: ReplyFormat, messageId: string, sequence: number) {
  const reference = {msg_id: messageId, msg_seq: sequence};
  return format === 'markdown'
    ? {...reference, msg_type: 2, markdown: {content}}
    : {...reference, msg_type: 0, content};
}

export class MarkdownRejected extends Error {
  constructor(readonly code: number) { super('QQ rejected native Markdown'); }
}

export function isMarkdownRejection(msgType: unknown, httpStatus: number | undefined, code: unknown): code is number {
  // Tencent OpenAPI documents these as Markdown-specific content, authorization or parameter errors.
  return msgType === 2 && (httpStatus === 400 || httpStatus === 403 || httpStatus === 422) &&
    (code === 50055 || code === 50056 || code === 50057);
}

export function markdownToText(content: string) {
  let fence: string | undefined;
  const lines = content.split(/\r?\n/).flatMap(line => {
    const boundary = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (boundary && boundary[1][0] === fence[0] && boundary[1].length >= fence.length && !boundary[2].trim()) {
        fence = undefined;
        return [];
      }
      return [line];
    }
    if (boundary) {
      fence = boundary[1];
      return [];
    }

    const text = line
      .replace(/^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/, '$1')
      .replace(/^(\s*)[-+*][ \t]+/, '$1• ')
      .replace(/^ {0,3}(?:-{3,}|_{3,}|\*{3,})\s*$/, '────────');
    // Match code spans and link targets before emphasis so literal syntax survives.
    return [text.replace(
      /(?<ticks>`+)(?<code>.+?)\k<ticks>|!?\[(?<label>[^\]]*)\]\((?<url>https?:\/\/[^\s()]+)\)|(?<marker>\*\*|__|~~|\*|_)(?<emphasis>[^\s].*?[^\s]|[^\s])\k<marker>/g,
      (match, _ticks, code, label, url, marker, emphasis, offset, original) => {
        if (code !== undefined) return code;
        if (url !== undefined) return label && label !== url ? label + ' (' + url + ')' : url;
        // Keep underscores inside identifiers and lone asterisks inside equations.
        if ((marker.startsWith('_') || marker === '*') &&
            (/\p{L}|\p{N}/u.test(original[offset - 1] ?? '') ||
              /\p{L}|\p{N}/u.test(original[offset + match.length] ?? ''))) return match;
        return marker === '~~' ? '〔划除：' + emphasis + '〕' : emphasis;
      }
    )];
  });
  const text = lines.join('\n');
  return text.trim() ? text : content;
}
