import {lookup} from 'node:dns';
import {isIP} from 'node:net';
import ipaddr from 'ipaddr.js';
import {Agent} from 'undici';

export function httpUrl(value: unknown, base?: string) {
  if (typeof value !== 'string' || !value.trim() || value.length > 8192) return;
  const url = URL.parse(value, base);
  if (url && (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return url;
}

function isPublic(address: string) {
  const ip = ipaddr.process(address);
  return ip.range() === 'unicast';
}

// Only embed public-facing URLs. QQ fetches the resource, not this process.
export function publicRssUrl(value: string, trustedOrigin?: string) {
  const url = httpUrl(value);
  if (!url || url.origin === trustedOrigin) return;
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIP(host) ? !isPublic(host) : !host.includes('.') || /\.(localhost|local|internal)$/.test(host)) return;
  return url.href;
}

const publicRequests = new Agent({connect: {
  lookup(hostname, options, done) {
    lookup(hostname, {...options, all: true}, (error, addresses) => {
      if (error) return done(error, '', 0);
      const allowed = addresses.filter(({address}) => isPublic(address));
      const first = allowed[0];
      if (!first) return done(new Error('non_public_address'), '', 0);
      // Validate the actual DNS answer supplied to the socket, including after redirects.
      if (options.all) return done(null, allowed);
      done(null, first.address, first.family);
    });
  }
}});

const redirects = new Set([301, 302, 303, 307, 308]);

export class RssHttpError extends Error {
  constructor(readonly status: number) {
    super('rss_http_error');
  }
}

export async function downloadResource(
  location: string, maxBytes: number, signal: AbortSignal, trustedFeedOrigin?: string
) {
  let url = httpUrl(location);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  for (let hop = 0; url; hop++) {
    const privateFeed = url.origin === trustedFeedOrigin;
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    if (!privateFeed && isIP(hostname) && !isPublic(hostname)) throw new Error('non_public_address');
    const options = {
      signal: deadline,
      redirect: 'manual' as const,
      dispatcher: privateFeed ? undefined : publicRequests
    };
    const response = await fetch(url, options);
    if (redirects.has(response.status)) {
      await response.body?.cancel();
      const next = httpUrl(response.headers.get('location'), url.href);
      if (hop >= 3 || !next || (url.protocol === 'https:' && next.protocol === 'http:')) {
        throw new Error('unsafe_redirect');
      }
      url = next;
      continue;
    }
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
      await response.body?.cancel();
      if (!response.ok) throw new RssHttpError(response.status);
      throw new Error('invalid_response');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const {done, value} = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel();
          throw new Error('response_too_large');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return {bytes: Buffer.concat(chunks, size), url: url.href, contentType: response.headers.get('content-type')};
  }
  throw new Error('invalid_url');
}
