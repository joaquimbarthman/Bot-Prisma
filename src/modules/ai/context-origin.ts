import type { ChannelAudience } from "./channel-policy.js";

export type ContextOrigin = { guildId: string; channelId: string; audience: ChannelAudience; localOnly?: boolean };

// Prefixa as chaves existentes para manter a deduplicação e os dados legados.
export function originPrefix(origin: ContextOrigin): string {
  return `discord:${origin.guildId}:${origin.channelId}:${origin.audience}:${origin.localOnly ? "local:" : ""}`;
}

export function memoryOrigin(key?: string): ContextOrigin | undefined {
  const match = key?.match(/^discord:(\d+):(\d+):(public|verified|adult-public|adult-verified):(local:)?/);
  return match ? { guildId: match[1], channelId: match[2], audience: match[3] as ChannelAudience, localOnly: !!match[4] } : undefined;
}

export function learningOriginPrefix(origin: ContextOrigin): string {
  return `discord_${origin.channelId}_${origin.audience.replace("-", "_")}__`;
}
