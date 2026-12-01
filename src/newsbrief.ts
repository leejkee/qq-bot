export type NewsConfig = {
  baseUrl: string;
  topicId: string;
  command: string;
};

type NewsResult =
  | {kind: 'issue'; issueNo: number; generatedOn: string; body: string}
  | {kind: 'empty' | 'missing_topic' | 'unavailable'; status?: number};

export async function latestNews(config: NewsConfig, request = fetch): Promise<NewsResult> {
  try {
    const base=config.baseUrl.replace(/\/+$/, '');
    const url=base+'/v1/topics/'+encodeURIComponent(config.topicId)+'/issues/latest';
    const response=await request(url,{redirect:'error',signal:AbortSignal.timeout(5_000)});
    if (response.status===404) {
      const data=await response.json();
      if (data?.error==='no_issue') return {kind:'empty'};
      if (data?.error==='topic_not_found') return {kind:'missing_topic'};
    } else if (response.ok) {
      const data=await response.json();
      if (data?.topic_id===config.topicId && Number.isSafeInteger(data.issue_no) && data.issue_no>0 &&
          typeof data.generated_on==='string' && /^\d{4}-\d{2}-\d{2}$/.test(data.generated_on) &&
          typeof data.body_md==='string' && data.body_md.trim()) {
        return {kind:'issue',issueNo:data.issue_no,generatedOn:data.generated_on,body:data.body_md.trim()};
      }
    } else {
      await response.body?.cancel();
    }
    return {kind:'unavailable',status:response.status};
  } catch {
    return {kind:'unavailable'};
  }
}

export function newsMessages(issue: Extract<NewsResult, {kind:'issue'}>) {
  const lines=Array.from(`## 新闻简报 · 第 ${issue.issueNo} 期（${issue.generatedOn}）\n\n${issue.body}`);
  const messages: string[]=[];
  const maxLength=1600;
  // Allow four accepted replies and leave room for a Markdown rejection followed by fallback.
  const maxMessages=4;
  const notice='\n\n（本期内容较长，余下内容未在群内展示。）';
  let cursor=0;
  while (cursor<lines.length && messages.length<maxMessages) {
    let end=Math.min(cursor+maxLength,lines.length);
    const truncate=messages.length===maxMessages-1 && end<lines.length;
    if (truncate) end-=Array.from(notice).length;
    if (end<lines.length) {
      const boundary=lines.slice(cursor,end).lastIndexOf('\n');
      if (boundary>maxLength/2) end=cursor+boundary+1;
    }
    const message=lines.slice(cursor,end).join('').trimEnd()+(truncate ? notice : '');
    if (message) messages.push(message);
    cursor=end;
  }
  return messages;
}
