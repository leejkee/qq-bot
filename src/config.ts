import {isAbsolute, join, resolve} from 'node:path';
import {copyFileSync, linkSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {parseEnv} from 'node:util';
import {isDeepSeekChatEndpoint} from './llm.js';
import type {NewsbriefConfig} from './newsbrief.js';
import type {ReplyFormat} from './qq-reply-format.js';

const keys = ['BOT_APPID', 'BOT_SECRET', 'BOT_SANDBOX', 'LLM_CHAT_URL', 'LLM_API_KEY', 'LLM_MODEL'] as const;

function readInitConfig(projectDir: string) {
  const destination = join(projectDir, 'init.config');
  try {
    return readFileSync(destination, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('无法读取项目目录中的 init.config', {cause: error});
    }
  }

  try {
    const staging = mkdtempSync(join(projectDir, '.init-config-'));
    try {
      const copy = join(staging, 'init.config');
      copyFileSync(join(projectDir, 'init.config.example'), copy);
      // Publish a complete copy without replacing a file created by another startup.
      try {
        linkSync(copy, destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    } finally {
      rmSync(staging, {recursive: true, force: true});
    }
    return readFileSync(destination, 'utf8');
  } catch (error) {
    throw new Error('无法从 init.config.example 创建或读取 init.config', {cause: error});
  }
}

export function readStartupConfig(environment: NodeJS.ProcessEnv, projectDir = process.cwd()) {
  const settings: Record<string, string | undefined> = parseEnv(readInitConfig(projectDir));
  for (const key of keys) {
    if (Object.hasOwn(settings, key)) throw new Error(key + ' 应配置在 .env 中');
    settings[key] = environment[key];
  }
  return readConfig({...settings, NODE_ENV: environment.NODE_ENV});
}

function readNewsbriefConfig(env: NodeJS.ProcessEnv): NewsbriefConfig | undefined {
  const topicId = env.NEWSBRIEF_TOPIC_ID?.trim();
  if (!topicId) return;
  if (!/^[a-f0-9]{64}$/.test(topicId)) throw new Error('NEWSBRIEF_TOPIC_ID 需要 64 位十六进制主题 ID');
  const url = URL.parse(env.NEWSBRIEF_BASE_URL?.trim() || 'http://127.0.0.1:8080');
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('NEWSBRIEF_BASE_URL 需要有效的 HTTP 或 HTTPS 服务地址');
  }
  return {baseUrl: url.href, topicId};
}

export function readConfig(env: NodeJS.ProcessEnv) {
  const missing = keys.filter(key => !env[key]?.trim());
  if (missing.length) throw new Error('缺少 ' + missing.join(', '));
  const url = URL.parse(env.LLM_CHAT_URL!);
  if (!url || url.protocol !== 'https:' || url.username || url.password) throw new Error('LLM_CHAT_URL 无效');
  if (!['true', 'false'].includes(env.BOT_SANDBOX!)) throw new Error('BOT_SANDBOX 需要 true 或 false');
  const probe = env.QQBOT_EVENT_PROBE ?? 'false';
  if (!['true', 'false'].includes(probe)) throw new Error('QQBOT_EVENT_PROBE 需要 true 或 false');
  const search = env.LLM_WEB_SEARCH?.trim() ?? 'false';
  if (search !== 'true' && search !== 'false') throw new Error('LLM_WEB_SEARCH 需要 true 或 false');
  if (search === 'true' && !isDeepSeekChatEndpoint(url)) {
    throw new Error('LLM_WEB_SEARCH 需要 DeepSeek 官方 Chat Completions 地址');
  }
  const model = env.LLM_MODEL!.trim();
  const imageInput = env.LLM_IMAGE_INPUT?.trim() ?? 'false';
  if (imageInput !== 'true' && imageInput !== 'false') throw new Error('LLM_IMAGE_INPUT 需要 true 或 false');
  if (imageInput === 'true' && (model !== 'deepseek-flash' || !isDeepSeekChatEndpoint(url))) {
    throw new Error('LLM_IMAGE_INPUT 需要 DeepSeek 官方 Chat Completions 地址和 deepseek-flash 模型');
  }
  const replyFormat = env.QQBOT_REPLY_FORMAT?.trim() ?? 'markdown';
  if (replyFormat !== 'markdown' && replyFormat !== 'text') throw new Error('QQBOT_REPLY_FORMAT 需要 markdown 或 text');
  const newsCommand = env.NEWSBRIEF_COMMAND?.trim().replace(/^\//, '') || 'sgn';
  if (!/^[\p{L}\p{N}_-]{1,16}$/u.test(newsCommand)) {
    throw new Error('NEWSBRIEF_COMMAND 需要单个命令名，例如 sgn 或 新闻');
  }
  const trendRadarEndpoint = env.TRENDRADAR_MCP_URL?.trim();
  let trendRadar;
  if (trendRadarEndpoint) {
    const endpoint = URL.parse(trendRadarEndpoint);
    if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol) ||
        endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw new Error('TRENDRADAR_MCP_URL 需要有效的 HTTP 或 HTTPS MCP 地址');
    }
    if (newsCommand === 'news') throw new Error('NEWSBRIEF_COMMAND 与 TrendRadar 的 /news 冲突');
    trendRadar = {url: endpoint.href, rssFeed: env.TRENDRADAR_RSS_FEED?.trim() || undefined};
  }
  const mode = env.NODE_ENV ?? 'development';
  if (!['development', 'test', 'production'].includes(mode)) throw new Error('NODE_ENV 无效');
  function directory(key: string, fallback: string, production: string) {
    const path = env[key] ?? (mode === 'production' ? production : fallback);
    if (!path.trim() || (mode === 'production' && !isAbsolute(path))) {
      throw new Error(key + ' 需要有效的目录路径，生产环境需要绝对路径');
    }
    return resolve(path);
  }
  const configDir = directory('QQBOT_CONFIG_DIR', './config', '/etc/qq-bot');
  function integer(key: string, fallback: number, maximum: number) {
    const raw = env[key]?.trim() ?? String(fallback);
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || value < 1 || value > maximum) throw new Error(key + ' 需要 1 到 ' + maximum + ' 的整数');
    return value;
  }
  const promptFile = env.LLM_SYSTEM_PROMPT_FILE?.trim();
  let systemPrompt: string | undefined;
  if (promptFile) {
    try {
      systemPrompt = readFileSync(resolve(configDir, promptFile), 'utf8').trim();
    } catch {
      throw new Error('无法读取 LLM_SYSTEM_PROMPT_FILE 指定的文件');
    }
    if (!systemPrompt) throw new Error('LLM_SYSTEM_PROMPT_FILE 指定的文件为空');
  }
  return {
    configDir, newsCommand: '/' + newsCommand, newsbrief: readNewsbriefConfig(env), trendRadar, replyFormat: replyFormat as ReplyFormat,
    window: {messages: integer('CONTEXT_MAX_MESSAGES', 30, 2000), minutes: integer('CONTEXT_WINDOW_MINUTES', 10, 1440),
      tokens: integer('CONTEXT_HISTORY_TOKENS', 1500, 100000)},
    store: {messages: integer('GROUP_STORE_MAX_MESSAGES', 200, 2000), minutes: integer('GROUP_STORE_TTL_MINUTES', 60, 1440)},
    eventProbe: probe === 'true',
    dataDir: directory('QQBOT_DATA_DIR', './data', '/var/lib/qq-bot'),
    logDir: directory('QQBOT_LOG_DIR', './logs', '/var/log/qq-bot'),
    appid: env.BOT_APPID!.trim(), secret: env.BOT_SECRET!, sandbox: env.BOT_SANDBOX === 'true',
    llm: {url: url.href, key: env.LLM_API_KEY!, model, webSearch: search === 'true', imageInput: imageInput === 'true', systemPrompt,
      timeoutMs: integer('LLM_REQUEST_TIMEOUT_SECONDS', 60, Math.floor(0x7fffffff / 1000)) * 1000}
  };
}
export type Config = ReturnType<typeof readConfig>;
