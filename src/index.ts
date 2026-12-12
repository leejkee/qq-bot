#!/usr/bin/env node
import {readStartupConfig} from './config.js';
import {createGroupBot} from './groups.js';
import {createCompletion} from './llm.js';
import {createGroupConversation} from './conversation.js';
import {formatSystemPrompt} from './qq-reply-format.js';
import {createQqRssSender} from './qq-rss-push.js';
import {startCollectControl} from './rss/control.js';
import {startRssPolling} from './rss/service.js';

const consoleProbe = process.argv.slice(2).includes('--console-probe');
function load() {
  try {
    return readStartupConfig(
      {...process.env, NODE_ENV: consoleProbe ? 'development' : process.env.NODE_ENV ?? 'production'},
      process.cwd(), new URL('../init.config.example', import.meta.url)
    );
  }
  catch (error) {
    console.error(error instanceof Error ? error.message : '配置无效');
    process.exit(78);
  }
}
const config = load();
const complete = createCompletion(config.llm);
const conversation = createGroupConversation(
  complete, formatSystemPrompt(config.llm.systemPrompt, config.replyFormat), config.window
);
const bot = createGroupBot({...config, consoleProbe, imageInput: config.llm.imageInput}, conversation);
try {
  // Await the SDK operations directly: its Session.start does not propagate async token/port failures.
  await bot.sessionManager.getAccessToken();
  const self = await bot.getSelfInfo();
  bot.self_id = self.id;
  bot.selfName = typeof self.username === 'string' ? self.username.trim().slice(0, 64) || undefined : undefined;
  await bot.receiver.start(bot.sessionManager);
  const rss = startRssPolling(config.rssSources, config.dataDir, createQqRssSender(bot), complete);
  const stopControl = await startCollectControl(rss.collect);
  const shutdown = async () => {
    try {
      stopControl?.();
      const rssStopped = rss.stop();
      await bot.receiver.stop(bot.sessionManager);
      await Promise.allSettled([...bot.pendingReplies, rssStopped]);
      process.exit(0);
    } catch {
      console.error('qq_shutdown_failed');
      process.exit(1);
    }
  };
  process.once('SIGTERM', shutdown);
  if (consoleProbe) process.once('SIGINT', shutdown);
  console.info('qq_webhook_ready');
} catch {
  console.error('qq_start_failed');
  process.exit(1);
}
