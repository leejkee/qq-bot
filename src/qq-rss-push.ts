import type {GroupBot} from './groups.js';
import {detectImageType} from './qq-images.js';
import {downloadResource} from './rss/http.js';
import type {RssSender} from './rss/service.js';

export function createQqRssSender(bot: GroupBot, download = downloadResource): RssSender {
  return async (groupId, message, signal) => {
    if (message.type === 'text') {
      await bot.postGroupMessage(groupId, {msg_type: 0, content: message.text}, signal);
      return;
    }
    await sendRssImage(bot, groupId, message, signal, undefined, download);
  };
}

export async function sendRssImage(
  bot: GroupBot, groupId: string, message: {url: string; trustedOrigin?: string}, signal: AbortSignal,
  reply?: {msg_id: string; msg_seq: number}, download = downloadResource
) {
  const image = await download(message.url, 3 * 1024 * 1024, signal, message.trustedOrigin);
  if (!detectImageType(image.bytes)) throw new Error('invalid_rss_image');
  const path = `/v2/groups/${encodeURIComponent(groupId)}/files`;
  async function upload(file: {file_data: string} | {url: string}) {
    const {data} = await bot.request.post(path, {file_type: 1, srv_send_msg: false, ...file}, {signal});
    if (typeof data?.file_info !== 'string' || !data.file_info) throw new Error('qq_media_upload_failed');
    return data.file_info;
  }
  let fileInfo: string;
  try {
    fileInfo = await upload({file_data: image.bytes.toString('base64')});
  } catch (error) {
    signal.throwIfAborted();
    if (reply || new URL(image.url).origin === message.trustedOrigin) throw error;
    fileInfo = await upload({url: image.url});
  }
  await bot.postGroupMessage(groupId, {...reply, msg_type: 7, media: {file_info: fileInfo}}, signal);
}
