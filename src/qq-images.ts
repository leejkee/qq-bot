const imageHost = 'multimedia.nt.qq.com.cn';
const maxImages = 3;
const maxImageBytes = 4 * 1024 * 1024;

function parseImageUrl(value: unknown) {
  if (typeof value !== 'string' || value.length > 8192) return;
  const url = URL.parse(value.startsWith(imageHost + '/') ? 'https://' + value : value);
  if (url?.origin !== 'https://' + imageHost || url.pathname !== '/download' ||
      url.username || url.password || url.hash) return;
  return url;
}

export function readQuestionImageUrls(attachments: readonly unknown[]): readonly string[] | null {
  const urls: string[] = [];
  for (const item of attachments) {
    if (!item || typeof item !== 'object' || !('content_type' in item) ||
        typeof item.content_type !== 'string' || !/^image(?:\/|$)/i.test(item.content_type)) continue;
    const url = parseImageUrl('url' in item ? item.url : undefined);
    if (!url || urls.length >= maxImages) return null;
    urls.push(url.href);
  }
  return urls;
}

export function detectImageType(bytes: Buffer) {
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  const gifHeader = bytes.toString('ascii', 0, 6);
  if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') return 'image/gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
}

export async function downloadQuestionImage(source: string, request = fetch): Promise<string | undefined> {
  const url = parseImageUrl(source);
  if (!url) return;
  try {
    const response = await request(url, {redirect: 'error', signal: AbortSignal.timeout(5_000)});
    if (!response.ok || Number(response.headers.get('content-length')) > maxImageBytes) {
      await response.body?.cancel();
      return;
    }
    if (!response.body) return;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const {done, value} = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxImageBytes) {
          await reader.cancel();
          return;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = Buffer.concat(chunks, size);
    const mimeType = detectImageType(bytes);
    if (mimeType) return `data:${mimeType};base64,${bytes.toString('base64')}`;
  } catch {
    return;
  }
}
