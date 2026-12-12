import {AnswerError, type ChatMessage} from './conversation.js';

type ModelConfig = {url: string; key: string; model: string; webSearch: boolean; timeoutMs: number};

export function isDeepSeekChatEndpoint(url: URL) {
  return url.origin === 'https://api.deepseek.com' &&
    ['/chat/completions', '/v1/chat/completions'].includes(url.pathname);
}

function containsWebLink(text: string) {
  const links = text.match(/\bhttps?:\/\/[^\s<>"“”‘’`，。！？；、]+/gi);
  return links?.some(link => URL.canParse(link)) ?? false;
}

export function createCompletion(config: ModelConfig, request = fetch) {
  const endpoint = URL.parse(config.url);
  const supportsReadUrl = config.model === 'deepseek-flash' && endpoint !== null && isDeepSeekChatEndpoint(endpoint);
  return async (messages: readonly ChatMessage[], currentQuestion?: string,
    control?: {signal?: AbortSignal; tools?: boolean}): Promise<string> => {
    const last = messages.at(-1);
    const imageInput = last?.role === 'user' && typeof last.content !== 'string';
    const webSearch = control?.tools !== false && config.webSearch && !imageInput;
    const text = last?.role === 'user' && typeof last.content === 'string' ? last.content : '';
    const readUrl = control?.tools !== false && supportsReadUrl && !imageInput && containsWebLink(currentQuestion ?? text);
    const tools = [];
    if (webSearch) tools.push({type: 'deepseek_web_search'});
    if (readUrl) tools.push({type: 'deepseek_read_url'});
    // DeepSeek skips standalone link reading when thinking and search are both enabled.
    const options = imageInput ? {response_format: {type: 'json_object'}, thinking: {type: 'disabled'}} : tools.length ? {
      tools, thinking: {type: readUrl ? 'disabled' : 'enabled'}
    } : {};
    const timeout = AbortSignal.timeout(config.timeoutMs);
    const response = await request(config.url, {
      method: 'POST', redirect: 'error', signal: control?.signal ? AbortSignal.any([control.signal, timeout]) : timeout,
      headers: {authorization: 'Bearer ' + config.key, 'content-type': 'application/json'},
      body: JSON.stringify({model: config.model, stream: false, messages, ...options})
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new AnswerError('http_error', response.status);
    }
    const data = await response.json();
    const message = data?.choices?.[0]?.message;
    const answer = message?.content;
    if (typeof answer !== 'string' || !answer.trim()) throw new AnswerError('empty_answer');
    const steps = message.server_tool_calls;
    if (webSearch && Array.isArray(steps) &&
        steps.some(step => Array.isArray(step?.calls) &&
          step.calls.some((call: {type?: string; status?: string} | null) =>
            call?.type === 'deepseek_web_search' && call.status === 'completed'))) {
      console.info(JSON.stringify({stage: 'llm_web_search_completed'}));
    }
    return answer.trim();
  };
}
