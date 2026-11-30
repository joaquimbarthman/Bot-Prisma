import { withPrismaConversation } from "./runtime.js";

const maxActive = 8;
const maxQueued = 128;
const messageTtl = 5 * 60_000;
const seen = new Map<string, number>();
const processing = new Set<string>();
const waiting: Array<() => void> = [];
let queued = 0;
let active = 0;

export function conversationChannelKey(guildId: string, channelId: string): string {
  return `${guildId}:${channelId}:`;
}

export async function schedulePrismaTurn<T>(
  channelKey: string, operation: () => Promise<T>, messageId?: string,
): Promise<T | undefined> {
  if (queued >= maxQueued || (!messageId && (active >= maxActive || queued > active))) return;
  if (messageId) {
    const now = Date.now();
    for (const [id, expires] of seen) {
      if (expires > now) break;
      seen.delete(id);
    }
    if (processing.has(messageId) || seen.has(messageId)) return;
    processing.add(messageId);
  }
  queued++;
  try {
    return await withPrismaConversation(`turn:${channelKey}`, async () => {
      if (active >= maxActive) await new Promise<void>(resolve => waiting.push(resolve));
      else active++;
      try {
        return await operation();
      } finally {
        const next = waiting.shift();
        if (next) next();
        else active--;
      }
    });
  } finally {
    queued--;
    if (messageId) {
      processing.delete(messageId);
      seen.set(messageId, Date.now() + messageTtl);
      if (seen.size > 10_000) seen.delete(seen.keys().next().value!);
    }
  }
}
