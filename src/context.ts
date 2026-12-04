import type {GroupMessage, GroupSnapshot} from './group-messages.js';

export type WindowPolicy = {messages: number; minutes: number; tokens: number};

type ContextLine = {prefix: string; text: string; replyTo?: number};

function quote(value: string) {
  return JSON.stringify(value).replace(/[\u0085\u2028\u2029]/gu, char =>
    '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
}

function render(line: ContextLine) {
  const reference = line.replyTo === undefined ? '' : ` 引用=#${line.replyTo}`;
  return `${line.prefix}${reference} 正文=${quote(line.text)}`;
}

function historyText(message: GroupMessage) {
  if (!message.imageSummary) return [message.content, message.attachmentText].filter(Boolean).join(' ');
  const otherAttachments = message.attachmentText?.split(' ').filter(label => label !== '[图片]').join(' ');
  return [message.content, `[图片摘要：${message.imageSummary}]`, otherAttachments].filter(Boolean).join(' ');
}

export function buildContext(snapshot: GroupSnapshot, trigger: GroupMessage, policy: WindowPolicy, question = trigger.content) {
  const earliest = trigger.timestamp - policy.minutes * 60_000;
  const window = snapshot.filter(message => message.groupId === trigger.groupId && message.id !== trigger.id &&
    message.timestamp >= earliest && message.timestamp <= trigger.timestamp)
    .sort((left, right) => left.timestamp - right.timestamp).slice(-policy.messages);
  const byId = new Map(window.map(message => [message.id, message]));
  const byIndex = new Map(window.filter(message => message.messageIndex).map(message => [message.messageIndex, message]));
  const parent = (message: GroupMessage) => {
    const referenced = byId.get(message.replyTo ?? '') ?? byIndex.get(message.replyToIndex ?? '');
    return referenced === message ? undefined : referenced;
  };
  const priority = new Set<GroupMessage>();
  for (let ancestor = parent(trigger); ancestor && !priority.has(ancestor); ancestor = parent(ancestor)) {
    priority.add(ancestor);
  }
  const recent = [...window].reverse();
  for (const message of recent) {
    if (message.senderId === trigger.senderId || (message.isBot && parent(message)?.senderId === trigger.senderId)) priority.add(message);
  }
  for (const message of recent) priority.add(message);

  const nicknames = new Map<string, string>();
  for (const message of [trigger, ...recent]) {
    if (message.displayName && !nicknames.has(message.senderId)) nicknames.set(message.senderId, message.displayName);
  }
  const speakers = new Map<string, number>();
  function speaker(message: GroupMessage) {
    const name = message.displayName ?? nicknames.get(message.senderId);
    const nickname = name ? ` 昵称=${quote(name)}` : '';
    if (message.isBot) return '机器人' + nickname;
    const number = speakers.get(message.senderId) ?? speakers.size + 1;
    speakers.set(message.senderId, number);
    return `成员${number}${nickname}`;
  }
  const currentSpeaker = speaker(trigger);
  const numbers = new Map(window.map((message, index) => [message, index + 1]));
  const rows = new Map<GroupMessage, ContextLine>();
  let remaining = policy.tokens;
  for (const message of priority) {
    const referenced = parent(message);
    const row: ContextLine = {
      prefix: `[#${numbers.get(message)}] 时间=${message.timestamp} ${speaker(message)}`,
      replyTo: referenced ? numbers.get(referenced) : undefined, text: historyText(message)
    };
    let size = Buffer.byteLength(render(row));
    const available = remaining - Number(rows.size > 0);
    if (size > available) {
      if (available <= 0) break;
      const chars = Array.from(row.text.slice(0, available + 1));
      let low = 0;
      let high = Math.min(chars.length, available);
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        const shortened = render({...row, text: chars.slice(0, middle).join('') + '…'});
        if (Buffer.byteLength(shortened) <= available) low = middle;
        else high = middle - 1;
      }
      if (!low) continue;
      row.text = chars.slice(0, low).join('') + '…';
      size = Buffer.byteLength(render(row));
    }
    rows.set(message, row);
    remaining = available - size;
  }
  const quoted = parent(trigger);
  const history: string[] = [];
  for (const message of window) {
    const row = rows.get(message);
    if (!row) continue;
    const referenced = parent(message);
    history.push(render(referenced && rows.has(referenced) ? row : {...row, replyTo: undefined}));
  }
  return {
    history: history.join('\n'),
    current: render({prefix: `[当前问题] ${currentSpeaker}`,
      replyTo: quoted && rows.has(quoted) ? numbers.get(quoted) : undefined,
      text: [question, trigger.attachmentText].filter(Boolean).join(' ')})
  };
}
