import {createServer} from 'node:http';
import {once} from 'node:events';
import type {startRssPolling} from './service.js';

type Collect = ReturnType<typeof startRssPolling>['collect'];

export function createCollectServer(collect: Collect) {
  const server = createServer({maxHeaderSize: 2048, requestTimeout: 5000}, async (req, res) => {
    const reply = (status: number, message: string) => {
      res.writeHead(status, {'Content-Type': 'text/plain; charset=utf-8', Connection: 'close'});
      res.end(message + '\n');
    };
    if (req.method !== 'POST' || req.url !== '/collect') return reply(404, '未知操作');
    const length = Number(req.headers['content-length']);
    if (!Number.isInteger(length) || length < 0 || length > 512) return reply(400, '主题参数无效');
    try {
      req.setTimeout(5000);
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) body += chunk;
      req.socket.setTimeout(0);
      if (length && (!body.trim() || /[\x00-\x1f]/.test(body))) return reply(400, '主题参数无效');
      const result = await collect(body.trim().toLowerCase() || undefined);
      reply(result.status, result.message);
    } catch {
      if (!res.headersSent) reply(500, '采集请求失败');
    }
  });
  server.maxConnections = 16;
  return server;
}

// Only accept the named systemd descriptor. Never listen on a TCP port.
export async function startCollectControl(collect: Collect) {
  if (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== '1' ||
      process.env.LISTEN_FDNAMES !== 'qq-bot-collect') return;
  const server = createCollectServer(collect);
  server.listen({fd: 3});
  await once(server, 'listening');
  console.info('rss_control_ready');
  return () => {
    server.close();
    server.closeAllConnections();
  };
}
