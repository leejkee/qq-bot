import type {GroupMessage, GroupSnapshot} from './group-messages.js';

export type WindowPolicy = {messages: number; minutes: number; tokens: number};

export function buildContext(snapshot: GroupSnapshot, trigger: GroupMessage, policy: WindowPolicy) {
  const earliest = trigger.timestamp - policy.minutes * 60_000;
  const window = snapshot.filter(message => message.groupId === trigger.groupId && message.id !== trigger.id &&
    message.timestamp >= earliest && message.timestamp <= trigger.timestamp)
    .sort((left, right) => left.timestamp - right.timestamp).slice(-policy.messages);
  const byId = new Map(window.map(message => [message.id, message]));
  const byIndex = new Map(window.filter(message => message.messageIndex).map(message => [message.messageIndex, message]));
  const parent = (message: GroupMessage) => byId.get(message.replyTo ?? '') ?? byIndex.get(message.replyToIndex ?? '');
  const priority = new Set<GroupMessage>();
  for (let ancestor = parent(trigger); ancestor && !priority.has(ancestor); ancestor = parent(ancestor)) {
    priority.add(ancestor);
  }
  const recent = [...window].reverse();
  for (const message of recent) {
    if (message.senderId === trigger.senderId || (message.isBot && parent(message)?.senderId === trigger.senderId)) priority.add(message);
  }
  for (const message of recent) priority.add(message);

  const speakers = new Map<string, string>();
  function speaker(message: GroupMessage) {
    if (message.isBot) return '机器人';
    const known = speakers.get(message.senderId);
    if (known) return known;
    const alias = (message.displayName || '群友') + '#' + (speakers.size + 1);
    speakers.set(message.senderId, alias);
    return alias;
  }
  const currentSpeaker = speaker(trigger);
  const numbers = new Map(window.map((message, index) => [message, index + 1]));
  type Row = {id: number; time: number; speaker: string; text: string; replyTo?: number};
  const rows = new Map<GroupMessage, Row>();
  let remaining = policy.tokens - 2;
  for (const message of priority) {
    const row: Row = {id: numbers.get(message)!, time: message.timestamp, speaker: speaker(message),
      replyTo: numbers.get(parent(message)!), text: message.content};
    let size = Buffer.byteLength(JSON.stringify(row));
    const available = remaining - Number(rows.size > 0);
    if (size > available) {
      if (available <= 0) break;
      const chars = Array.from(message.content.slice(0, available));
      let low = 0;
      let high = Math.min(chars.length, available);
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        const shortened = JSON.stringify({...row, text: chars.slice(0, middle).join('') + '…'});
        if (Buffer.byteLength(shortened) <= available) low = middle;
        else high = middle - 1;
      }
      if (!low) continue;
      row.text = chars.slice(0, low).join('') + '…';
      size = Buffer.byteLength(JSON.stringify(row));
    }
    rows.set(message, row);
    remaining = available - size;
  }
  const quoted = parent(trigger);
  for (const [message, row] of rows) {
    if (!rows.has(parent(message)!)) delete row.replyTo;
  }
  return JSON.stringify({currentSpeaker, replyTo: quoted && rows.has(quoted) ? numbers.get(quoted) : undefined,
    history: window.filter(message => rows.has(message)).map(message => rows.get(message))});
}
