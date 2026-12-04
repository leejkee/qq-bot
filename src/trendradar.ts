import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {CallToolResultSchema} from '@modelcontextprotocol/sdk/types.js';

export type TrendRadarConfig = {url: string; rssFeed?: string};
type NewsResult = {kind: 'ok'; message: string} | {kind: 'empty' | 'unavailable'};

const limit = 5;

function displayText(value: string) {
  return Array.from(value.replace(/[<>]/g, '').replace(/\s+/g, ' ').trim()).slice(0, 100).join('');
}

export async function readTrendRadar(config: TrendRadarConfig): Promise<NewsResult> {
  const signal = AbortSignal.timeout(5_000);
  const transport = new StreamableHTTPClientTransport(new URL(config.url), {
    fetch: (input, init) => fetch(input, {
      ...init,
      redirect: 'error',
      signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
    }),
  });
  const client = new Client({name: 'qq-group-bot', version: '0.1.0'});
  try {
    await client.connect(transport, {signal});
    const result = await client.callTool(config.rssFeed
      ? {name: 'get_latest_rss', arguments: {feeds: [config.rssFeed], days: 7, limit}}
      : {name: 'get_latest_news', arguments: {limit, include_url: true}}, CallToolResultSchema, {signal});
    if (result.isError) return {kind: 'unavailable'};
    const body = Array.isArray(result.content)
      ? result.content.find(part => part?.type === 'text' && typeof part.text === 'string') : undefined;
    const structured = typeof result.structuredContent === 'object' ? result.structuredContent : null;
    // FastMCP may wrap a tool's JSON string in a structured result field.
    const serialized = structured && 'result' in structured && typeof structured.result === 'string'
      ? structured.result : body?.text;
    const payload = (structured && 'success' in structured ? structured : serialized ? JSON.parse(serialized) : null) as
      {success?: unknown; error?: {code?: unknown}; data?: unknown} | null;
    if (payload?.success === false && payload.error?.code === 'DATA_NOT_FOUND') return {kind: 'empty'};
    if (payload?.success !== true || !Array.isArray(payload.data)) return {kind: 'unavailable'};
    if (!payload.data.length) return {kind: 'empty'};

    const items = payload.data.slice(0, limit).flatMap(item => {
      const title = typeof item?.title === 'string' ? displayText(item.title) : '';
      if (!title) return [];
      const source = item.platform_name ?? item.feed_name;
      const name = typeof source === 'string' ? displayText(source).slice(0, 30) : '';
      const url = typeof item.url === 'string' ? URL.parse(item.url) : null;
      const link = url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
        url.href.length <= 160 ? url.href : '';
      return [[name ? `[${name}] ${title}` : title, link].filter(Boolean).join('\n')];
    });
    if (!items.length) return {kind: 'unavailable'};
    const heading = config.rssFeed ? 'TrendRadar · 最近 7 天 RSS' : 'TrendRadar · 最新热榜';
    return {kind: 'ok', message: [heading, ...items.map((item, index) => `${index + 1}. ${item}`)].join('\n\n')};
  } catch {
    return {kind: 'unavailable'};
  } finally {
    if (transport.sessionId) await transport.terminateSession().catch(() => {});
    await client.close();
  }
}
