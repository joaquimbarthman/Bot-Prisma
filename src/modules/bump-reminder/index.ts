import { ChannelType, OverwriteType, PermissionFlagsBits, type Client, type Message, type TextBasedChannel, type TextChannel } from "discord.js";
import { config } from "../../config.js";
import { awardBumpXp } from "../leveling/index.js";

type BumpEvidence = {
  content: string;
  author: { id: string; bot: boolean };
  embeds: ReadonlyArray<{ title?: string | null; description?: string | null }>;
};

const bumpXp = 20;
const rewardedBumps = new Set<string>();
let reminderTimer: NodeJS.Timeout | null = null;
let scheduledBumpAt = 0;
let notifiedBumpAt = 0;

export function bumpReminderContent(roleId = config.bumpReminder.roleId): string {
  return `<@&${roleId}> Já está na hora de usar o /bump neste canal.`;
}

export function isBumpMessage(message: BumpEvidence): boolean {
  if (!message.author.bot || message.author.id !== config.bumpReminder.sourceBotId) return false;
  const lines = [message.content, ...message.embeds.flatMap((embed) => [embed.title ?? "", embed.description ?? ""])];
  return lines.some((line) => /^\s*\**(?:bump(?:ed)?\s+done|bump\s+(?:realizado|feito)(?:\s+com\s+sucesso)?)\b/i.test(line));
}

async function syncBumpChannelPermissions(channel: TextChannel, botId: string): Promise<void> {
  const { guild, permissionOverwrites } = channel;
  const { roleId, sourceBotId } = config.bumpReminder;
  const role = await guild.roles.fetch(roleId);
  if (!role) throw new Error(`Cargo de bump ${roleId} não encontrado.`);

  const {
    ViewChannel, ReadMessageHistory, SendMessages, UseApplicationCommands, AttachFiles,
    EmbedLinks, UseExternalStickers, UseExternalEmojis, CreatePublicThreads, CreatePrivateThreads,
    SendMessagesInThreads, SendTTSMessages, SendVoiceMessages, SendPolls, UseExternalApps, AddReactions,
  } = PermissionFlagsBits;
  const read = ViewChannel | ReadMessageHistory;
  const blocked = SendMessages | AttachFiles | EmbedLinks | UseExternalStickers | UseExternalEmojis
    | CreatePublicThreads | CreatePrivateThreads | SendMessagesInThreads | SendTTSMessages
    | SendVoiceMessages | SendPolls | UseExternalApps | AddReactions;
  const managed = read | blocked | UseApplicationCommands;
  const rules = new Map([
    [guild.id, { type: OverwriteType.Role, allow: read, deny: blocked | UseApplicationCommands }],
    [role.id, { type: OverwriteType.Role, allow: read | UseApplicationCommands, deny: 0n }],
    [botId, { type: OverwriteType.Member, allow: read | SendMessages, deny: 0n }],
  ]);
  if (guild.members.cache.has(sourceBotId) || await guild.members.fetch(sourceBotId).catch(() => null)) {
    rules.set(sourceBotId, { type: OverwriteType.Member, allow: read | SendMessages | EmbedLinks, deny: 0n });
  }

  const updated = [...permissionOverwrites.cache.values()].map(({ id, type, allow, deny }) => {
    const rule = rules.get(id);
    const allowed = (allow.bitfield & ~managed) | (rule?.allow ?? 0n);
    const denied = (deny.bitfield & ~managed) | (rule?.deny ?? 0n);
    return { id, type, allow: allowed, deny: denied };
  });
  for (const [id, rule] of rules) {
    if (!permissionOverwrites.cache.has(id)) updated.push({ id, ...rule });
  }
  if (updated.every(({ id, allow, deny }) => {
    const existing = permissionOverwrites.cache.get(id);
    return existing?.allow.bitfield === allow && existing.deny.bitfield === deny;
  })) return;
  await permissionOverwrites.set(updated, "Canal público de bump sem mensagens de membros, com comandos para o cargo de bump");
}

async function sendBumpReminder(client: Client, bumpAt: number): Promise<void> {
  const channel = await client.channels.fetch(config.bumpReminder.channelId).catch(() => null);
  if (!channel?.isSendable() || channel.isDMBased()) {
    console.error(`[BUMP] Canal ${config.bumpReminder.channelId} não encontrado ou não permite mensagens.`);
    return;
  }
  if (scheduledBumpAt !== bumpAt || notifiedBumpAt >= bumpAt) return;
  await channel.send({
    content: bumpReminderContent(),
    allowedMentions: { parse: [], roles: [config.bumpReminder.roleId] },
    nonce: `bump-${bumpAt}`,
    enforceNonce: true,
  });
  notifiedBumpAt = Math.max(notifiedBumpAt, bumpAt);
}

function scheduleBumpReminder(client: Client, bumpAt: number): void {
  if (bumpAt <= scheduledBumpAt || bumpAt <= notifiedBumpAt) return;
  scheduledBumpAt = bumpAt;
  if (reminderTimer) clearTimeout(reminderTimer);
  const dueAt = bumpAt + config.bumpReminder.intervalHours * 60 * 60_000;
  reminderTimer = setTimeout(() => {
    reminderTimer = null;
    if (scheduledBumpAt !== bumpAt || notifiedBumpAt >= bumpAt) return;
    void sendBumpReminder(client, bumpAt).catch((error) => console.error("[BUMP] Falha ao enviar lembrete:", error));
  }, Math.max(0, dueAt - Date.now()));
  reminderTimer.unref();
  console.log(`[BUMP] Último bump em ${new Date(bumpAt).toISOString()}; lembrete agendado para ${new Date(dueAt).toISOString()}.`);
}

async function findLatestBump(channel: TextBasedChannel, botId: string): Promise<{ bumpAt: number; notified: boolean } | null> {
  let before: string | undefined;
  let latestReminderAt = 0;
  for (let page = 0; page < 5; page += 1) {
    const messages = await channel.messages.fetch({ limit: 100, before });
    let bumpAt = 0;
    for (const message of messages.values()) {
      if (message.author.id === botId && message.content === bumpReminderContent()) {
        latestReminderAt = Math.max(latestReminderAt, message.createdTimestamp);
      }
      if (isBumpMessage(message)) bumpAt = Math.max(bumpAt, message.createdTimestamp);
    }
    if (bumpAt) return { bumpAt, notified: latestReminderAt > bumpAt };
    const oldest = [...messages.values()].at(-1);
    if (!oldest || messages.size < 100) break;
    before = oldest.id;
  }
  return null;
}

export async function handleBumpMessage(client: Client, message: Message): Promise<void> {
  if (message.channelId !== config.bumpReminder.channelId || !message.inGuild()) return;
  if (!message.author.bot) {
    await message.delete();
    return;
  }
  if (!isBumpMessage(message)) return;
  scheduleBumpReminder(client, message.createdTimestamp);
  const interaction = message.interactionMetadata ?? message.interaction;
  const user = interaction?.user;
  if (!user || user.bot || rewardedBumps.has(interaction.id)) return;
  rewardedBumps.add(interaction.id);
  try {
    const member = await message.guild.members.fetch(user.id);
    if (!member.roles.cache.has(config.bumpReminder.roleId)) {
      rewardedBumps.delete(interaction.id);
      return;
    }
    await awardBumpXp(member, bumpXp);
  } catch (error) {
    rewardedBumps.delete(interaction.id);
    throw error;
  }
  if (rewardedBumps.size > 1_000) {
    const oldest = rewardedBumps.values().next().value;
    if (oldest) rewardedBumps.delete(oldest);
  }
  await message.reply({
    content: `<@${user.id}>, valeu por divulgar a Prismoria! Você ganhou **${bumpXp} XP** pelo bump. 💎`,
    allowedMentions: { parse: [], users: [user.id], repliedUser: false },
  });
}

export function startBumpReminder(client: Client): void {
  void (async () => {
    const channel = await client.channels.fetch(config.bumpReminder.channelId).catch(() => null);
    if (channel?.type !== ChannelType.GuildText || !client.user) {
      console.error(`[BUMP] Canal ${config.bumpReminder.channelId} não encontrado ou não é texto.`);
      return;
    }
    await syncBumpChannelPermissions(channel, client.user.id)
      .catch((error) => console.error("[BUMP] Falha ao atualizar as permissões do canal:", error));
    const latestBump = await findLatestBump(channel, client.user.id);
    if (!latestBump) {
      console.log(`[BUMP] Nenhum /bump recente encontrado no canal ${config.bumpReminder.channelId}; aguardando o próximo bump.`);
      return;
    }
    if (latestBump.notified) {
      notifiedBumpAt = Math.max(notifiedBumpAt, latestBump.bumpAt);
      return;
    }
    scheduleBumpReminder(client, latestBump.bumpAt);
  })().catch((error) => console.error("[BUMP] Falha ao localizar o último bump:", error));
}
