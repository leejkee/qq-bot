export type NewsbriefConfig = {baseUrl: string; topicId: string};

type NewsIssue = {kind: 'issue'; issueNo: number; generatedOn: string; body: string};
type NewsResult = NewsIssue | {kind: 'empty' | 'missing_topic' | 'unavailable'; status?: number};

export async function latestNews(config: NewsbriefConfig): Promise<NewsResult> {
  try {
    const base = config.baseUrl.replace(/\/+$/, '');
    const url = `${base}/v1/topics/${config.topicId}/issues/latest`;
    const response = await fetch(url, {redirect: 'error', signal: AbortSignal.timeout(5_000)});
    if (response.status === 404) {
      const data = await response.json();
      if (data?.error === 'no_issue') return {kind: 'empty'};
      if (data?.error === 'topic_not_found') return {kind: 'missing_topic'};
    } else if (response.ok) {
      const data = await response.json();
      if (data?.topic_id === config.topicId && Number.isSafeInteger(data.issue_no) && data.issue_no > 0 &&
          typeof data.generated_on === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.generated_on) &&
          typeof data.body_md === 'string' && data.body_md.trim()) {
        return {kind: 'issue', issueNo: data.issue_no, generatedOn: data.generated_on, body: data.body_md.trim()};
      }
    } else {
      await response.body?.cancel();
    }
    return {kind: 'unavailable', status: response.status};
  } catch {
    return {kind: 'unavailable'};
  }
}

export function newsMessages(issue: NewsIssue) {
  // Convert the angle-bracket link destinations in newsbrief issues to QQ's link syntax.
  const body = issue.body.replace(/\]\(<(https?:\/\/[^\s<>]+)>\)/g, (_match, url: string) =>
    `](${url.replaceAll('(', '%28').replaceAll(')', '%29')})`);
  const content = Array.from(`## 新闻简报 · 第 ${issue.issueNo} 期（${issue.generatedOn}）\n\n${body}`);
  const messages: string[] = [];
  const maxLength = 1600;
  // Leave room for one Markdown rejection and plain-text fallback.
  const maxMessages = 4;
  const notice = '\n\n（本期内容较长，余下内容未在群内展示。）';
  let cursor = 0;
  while (cursor < content.length && messages.length < maxMessages) {
    let end = Math.min(cursor + maxLength, content.length);
    const truncate = messages.length === maxMessages - 1 && end < content.length;
    if (truncate) end -= Array.from(notice).length;
    if (end < content.length) {
      const boundary = content.slice(cursor, end).lastIndexOf('\n');
      if (boundary > maxLength / 2) end = cursor + boundary + 1;
    }
    const message = content.slice(cursor, end).join('').trim() + (truncate ? notice : '');
    if (message) messages.push(message);
    cursor = end;
  }
  return messages;
}
