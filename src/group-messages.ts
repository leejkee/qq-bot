export type GroupMessage = Readonly<{
  id: string;
  groupId: string;
  senderId: string;
  displayName?: string;
  timestamp: number;
  content: string;
  attachmentText?: string;
  imageSummary?: string;
  messageIndex?: string;
  replyTo?: string;
  replyToIndex?: string;
  mentionsBot: boolean;
  isBot: boolean;
}>;

export type GroupSnapshot = readonly GroupMessage[];

const triggerTtl = 10 * 60_000;

type GroupHistory = {
  messages: Map<string, {message: GroupMessage; receivedAt: number}>;
  triggers: Map<string, number>;
};

export class GroupMessageStore {
  constructor(private readonly messageLimit = 200, private readonly messageTtl = 60 * 60_000) {}
  private readonly groups = new Map<string, GroupHistory>();
  private cleanup?: NodeJS.Timeout;

  record(message: GroupMessage) {
    const now = Date.now();
    const {messages} = this.history(message.groupId);
    const previous = messages.get(message.id);
    if (previous && previous.receivedAt + this.messageTtl > now) {
      // Both event types can describe the same message. Keep the original position
      // and any reference details present in only one of the deliveries.
      if (!previous.message.isBot) {
        previous.message = Object.freeze({
          ...previous.message,
          displayName: previous.message.displayName ?? message.displayName,
          content: previous.message.content || message.content,
          attachmentText: previous.message.attachmentText ?? message.attachmentText,
          messageIndex: previous.message.messageIndex ?? message.messageIndex,
          replyTo: previous.message.replyTo ?? message.replyTo,
          replyToIndex: previous.message.replyToIndex ?? message.replyToIndex,
          mentionsBot: previous.message.mentionsBot || message.mentionsBot
        });
      }
      return;
    }
    messages.delete(message.id);
    messages.set(message.id, {message: Object.freeze(message), receivedAt: now});
    if (messages.size > this.messageLimit) {
      const oldest = messages.keys().next();
      if (!oldest.done) messages.delete(oldest.value);
    }
    this.scheduleCleanup();
  }

  snapshot(groupId: string): GroupSnapshot {
    const now = Date.now();
    const entries = this.groups.get(groupId)?.messages.values() ?? [];
    return Object.freeze(Array.from(entries)
      .filter(entry => entry.receivedAt + this.messageTtl > now)
      .map(entry => entry.message));
  }

  recordImageSummary(trigger: GroupMessage, imageSummary: string) {
    const entry = this.groups.get(trigger.groupId)?.messages.get(trigger.id);
    if (!entry || entry.receivedAt + this.messageTtl <= Date.now() || entry.message.isBot ||
        entry.message.senderId !== trigger.senderId || entry.message.timestamp !== trigger.timestamp) return;
    entry.message = Object.freeze({...entry.message, imageSummary});
  }

  hasTriggered(groupId: string, messageId: string) {
    const expiry = this.groups.get(groupId)?.triggers.get(messageId);
    return expiry !== undefined && expiry > Date.now();
  }

  markTriggered(groupId: string, messageId: string) {
    this.history(groupId).triggers.set(messageId, Date.now() + triggerTtl);
    this.scheduleCleanup();
  }

  private history(groupId: string) {
    let history = this.groups.get(groupId);
    if (!history) {
      history = {messages: new Map(), triggers: new Map()};
      this.groups.set(groupId, history);
    }
    return history;
  }

  private scheduleCleanup() {
    this.cleanup ??= setTimeout(() => {
      this.cleanup = undefined;
      const now = Date.now();
      for (const [groupId, {messages, triggers}] of this.groups) {
        for (const [id, entry] of messages) {
          if (entry.receivedAt + this.messageTtl <= now) messages.delete(id);
        }
        for (const [id, expiry] of triggers) {
          if (expiry <= now) triggers.delete(id);
        }
        if (!messages.size && !triggers.size) this.groups.delete(groupId);
      }
      if (this.groups.size) this.scheduleCleanup();
    }, 60_000).unref();
  }
}
