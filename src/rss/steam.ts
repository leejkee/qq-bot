import type {RssItem} from './parser.js';

// Steam publishes this snapshot as JSON. An offer can return at a new price or deadline.
export function parseSteamSpecials(bytes: Buffer, now = new Date()): RssItem[] {
  const deals: unknown = JSON.parse(bytes.toString('utf8'))?.specials?.items;
  if (!Array.isArray(deals)) throw new Error('invalid_feed');
  const items: RssItem[] = [];
  for (const deal of deals) {
    if (!deal?.discounted || deal.type !== 0 || deal.currency !== 'CNY' || deal.id === 2138330 ||
        !Number.isSafeInteger(deal.id) || deal.id <= 0 || typeof deal.name !== 'string' ||
        ![deal.original_price, deal.final_price, deal.discount_percent].every(v => Number.isSafeInteger(v) && v >= 0)) continue;
    const expires = new Date(deal.discount_expiration * 1000);
    if (!Number.isFinite(expires.valueOf()) || expires <= now) continue;
    const price = (fen: number) => '¥' + (fen / 100).toFixed(2);
    const link = 'https://store.steampowered.com/app/' + deal.id + '/';
    const guid = [deal.id, deal.discount_expiration, deal.final_price].join('-');
    const title = deal.name + ' · ' + price(deal.final_price) + '（-' + deal.discount_percent + '%）';
    const deadline = expires.toLocaleString('zh-CN', {timeZone: 'Asia/Shanghai', hour12: false});
    const text = '原价 ' + price(deal.original_price) + '，北京时间 ' + deadline + ' 截止。';
    items.push({key: guid, guid, title, text, html: '', link, publishedAt: now.toISOString(),
      expiresAt: expires.toISOString(), imageUrls: [], media: []});
  }
  return items;
}
