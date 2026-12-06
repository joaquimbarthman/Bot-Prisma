import type { GuildBasedChannel, GuildMember, Message } from "discord.js";
import { authorizedAudience, canReadPrismaChannel, canSharePublicMemory, currentAudience, type ChannelAudience } from "./channel-policy.js";
import { isPrismaUserRestricted } from "./runtime.js";

export class PrismaChannelUnavailable extends Error {}

function affected(channel: GuildBasedChannel, guildId: string, channelId: string): boolean {
  return channel.guild.id === guildId && (channel.id === channelId || (channel.isThread() && channel.parentId === channelId));
}

const active = new Set<ConversationAccess>();

export function cancelChannelTurns(guildId: string, channelId: string): void {
  for (const turn of active) turn.cancelIfAffected(guildId, channelId);
}

export function cancelOtherUserTurns(userId: string, except?: ConversationAccess): void {
  for (const turn of active) if (turn !== except) turn.cancelIfUser(userId);
}

export function cancelRestrictedUserTurns(guildId: string, userId: string, except?: ConversationAccess): void {
  for (const turn of active) if (turn !== except) turn.cancelIfGuildUser(guildId, userId);
}

export class ConversationAccess {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private readonly sources = new Map<GuildBasedChannel, ChannelAudience>();
  private typingTimer?: NodeJS.Timeout;
  audience?: ChannelAudience;

  constructor(private readonly channel: GuildBasedChannel, private readonly member: GuildMember) {
    active.add(this);
  }

  dispose(): void {
    this.stopTyping();
    active.delete(this);
  }

  startTyping(channel: Message<true>["channel"]): void {
    this.assertCurrent();
    const refresh = () => {
      if (!this.allowed()) {
        this.stopTyping();
        return;
      }
      void channel.sendTyping().catch(() => undefined);
    };
    this.typingTimer = setInterval(refresh, 8_000).unref();
    this.signal.addEventListener("abort", this.stopTyping, { once: true });
    refresh();
  }

  private readonly stopTyping = (): void => {
    clearInterval(this.typingTimer);
    this.typingTimer = undefined;
    this.signal.removeEventListener("abort", this.stopTyping);
  };

  get usesOtherChannels(): boolean { return [...this.sources.keys()].some(channel => channel.id !== this.channel.id); }

  cancelIfUser(userId: string): void {
    if (this.member.id === userId) this.controller.abort();
  }

  cancelIfGuildUser(guildId: string, userId: string): void {
    if (this.channel.guild.id === guildId) this.cancelIfUser(userId);
  }

  cancelIfAffected(guildId: string, channelId: string): void {
    if (affected(this.channel, guildId, channelId) || [...this.sources.keys()].some(channel => affected(channel, guildId, channelId))) {
      this.controller.abort();
    }
  }

  async start(): Promise<boolean> {
    if (await isPrismaUserRestricted(this.channel.guild.id, this.member.id)) return false;
    this.audience = await authorizedAudience(this.channel) ?? undefined;
    return this.allowed();
  }

  async authorizeMemorySource(channel: GuildBasedChannel, audience: ChannelAudience): Promise<boolean> {
    if (this.channel.guild.id !== channel.guild.id || !this.audience) return false;
    // Memórias de espaços com acesso limitado permanecem na origem.
    if (this.channel.id !== channel.id && (audience !== "public" || !canSharePublicMemory(channel))) return false;
    if (await authorizedAudience(channel) !== audience || this.signal.aborted || !canReadPrismaChannel(channel, this.member, audience)) return false;
    this.sources.set(channel, audience);
    return true;
  }

  private allowed(): boolean {
    return !this.signal.aborted && !!this.audience && currentAudience(this.channel) === this.audience
      && canReadPrismaChannel(this.channel, this.member, this.audience)
      && [...this.sources].every(([channel, audience]) => currentAudience(channel) === audience && canReadPrismaChannel(channel, this.member, audience)
        && (channel.id === this.channel.id || canSharePublicMemory(channel)));
  }

  async check(): Promise<void> {
    if (!this.signal.aborted) await authorizedAudience(this.channel);
    this.assertCurrent();
  }

  async reply(message: Message<true>, options: Parameters<Message<true>["reply"]>[0], restrictionNotice = false): Promise<Message<true>> {
    await this.check();
    if (!restrictionNotice && await isPrismaUserRestricted(this.channel.guild.id, this.member.id)) {
      throw new PrismaChannelUnavailable();
    }
    this.assertCurrent();
    const sent = await message.reply(options);
    this.stopTyping();
    return sent;
  }

  assertCurrent(): void {
    if (!this.allowed()) throw new PrismaChannelUnavailable();
  }
}
