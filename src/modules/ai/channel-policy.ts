import { ChannelType, OverwriteType, PermissionFlagsBits, type ChatInputCommandInteraction, type GuildBasedChannel, type GuildMember } from "discord.js";
import { config } from "../../config.js";
import { readGuildChannelBlocks, withPrismaConversation, writeGuildChannelBlocks } from "./runtime.js";

export const prismaChannelTypes = [
  ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.GuildMedia,
  ChannelType.PublicThread, ChannelType.AnnouncementThread, ChannelType.PrivateThread, ChannelType.GuildVoice,
] as const;

export function isLiveOnlyGameChat(channel: GuildBasedChannel): boolean {
  return channel.type === ChannelType.GuildText && channel.id === config.lfg.channelId;
}

export type ChannelAudience = "public" | "verified" | "adult-public" | "adult-verified";
const cache = new Map<string, { expires: number; blocks: ReadonlySet<string> }>();
const restricted = new Set([
  ...config.prismaAi.restrictedChannelIds, config.modLogChannelId, config.publicErrorChannelId,
  config.verification.panelChannelId, config.verification.logChannelId, config.reports.panelChannelId,
  config.reports.logChannelId, config.panelsChannelId, config.prismaAi.panelChannelId,
  config.punishmentCategoryId, config.customCalls.categoryId,
]);

async function blocksFor(guildId: string): Promise<ReadonlySet<string>> {
  const cached = cache.get(guildId);
  if (cached && cached.expires > Date.now()) return cached.blocks;
  return withPrismaConversation(`channel-policy:${guildId}`, async () => {
    const current = cache.get(guildId);
    if (current && current.expires > Date.now()) return current.blocks;
    const blocks = await readGuildChannelBlocks(guildId);
    cacheBlocks(guildId, blocks);
    return blocks;
  });
}

function cacheBlocks(guildId: string, blocks: ReadonlySet<string>): void {
  cache.delete(guildId);
  cache.set(guildId, { expires: Date.now() + 60_000, blocks });
  if (cache.size > 256) cache.delete(cache.keys().next().value!);
}

export function channelAudience(channel: GuildBasedChannel): ChannelAudience | null {
  const thread = channel.isThread();
  if (channel.type === ChannelType.PrivateThread || (thread && channel.locked)) return null;
  const parent = thread ? channel.parent : channel;
  if (!parent || !("permissionOverwrites" in parent) || !("nsfw" in parent)) return null;
  if (!prismaChannelTypes.includes(parent.type as typeof prismaChannelTypes[number])) return null;
  const voiceChat = parent.type === ChannelType.GuildVoice;
  if (parent.parentId && !parent.parent) return null;
  if ([channel.id, parent.id, parent.parentId].some(id => id && restricted.has(id))) return null;
  // Tickets e verificações individuais usam permissões explícitas para o solicitante.
  const me = channel.guild.members.me;
  if (!me || [parent, parent.parent].some(place => place?.permissionOverwrites.cache.some(overwrite =>
    overwrite.type === OverwriteType.Member && overwrite.id !== me.id &&
    (overwrite.allow.has(PermissionFlagsBits.ViewChannel, false)
      || (!voiceChat && overwrite.deny.has(PermissionFlagsBits.ViewChannel, false))),
  ))) return null;
  const everyone = channel.guild.roles.everyone;
  const liveOnly = isLiveOnlyGameChat(channel);
  const readPermissions = liveOnly ? [PermissionFlagsBits.ViewChannel]
    : voiceChat ? [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.Connect]
      : [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];
  const canRead = (role: Parameters<typeof parent.permissionsFor>[0]): boolean => {
    // A categoria precisa ser visível. Um canal dessincronizado define seu próprio acesso ao histórico.
    return (!parent.parent || parent.parent.permissionsFor(role, false)?.has(PermissionFlagsBits.ViewChannel, false) === true)
      && parent.permissionsFor(role, false)?.has(readPermissions, false) === true;
  };
  const isPublic = canRead(everyone);
  const verified = channel.guild.roles.cache.get(config.verification.verifiedRoleId);
  const sendPermission = thread ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages;
  const communityRoles = [everyone, verified].filter(role => role && !role.permissions.any(
    [PermissionFlagsBits.Administrator, PermissionFlagsBits.ManageGuild], false));
  const canSpeak = communityRoles.some(role => role && canRead(role) && parent.permissionsFor(role, false)?.has(sendPermission, false));
  const voiceWriter = voiceChat && communityRoles.some(role => role && canRead(role))
    && parent.permissionOverwrites.cache.some(overwrite => {
      if (overwrite.type !== OverwriteType.Role || !overwrite.allow.has(sendPermission, false)
        || overwrite.id === config.verification.staffRoleId || overwrite.id === config.reports.staffRoleId) return false;
      const role = channel.guild.roles.cache.get(overwrite.id);
      return !!role && !role.permissions.any([PermissionFlagsBits.Administrator, PermissionFlagsBits.ManageGuild,
        PermissionFlagsBits.ManageChannels], false) && canRead(role) && parent.permissionsFor(role, false)?.has(sendPermission, false) === true;
    });
  if (!canSpeak && !voiceWriter) return null;
  const botPermissions = channel.permissionsFor(me);
  if (!botPermissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory,
    sendPermission])) return null;
  if (parent.nsfw) return isPublic ? "adult-public" : "adult-verified";
  return isPublic ? "public" : "verified";
}

function eligibility(channel: GuildBasedChannel, blocks: ReadonlySet<string>): ChannelAudience | null {
  if (blocks.has(channel.id) || (channel.isThread() && channel.parentId && blocks.has(channel.parentId))) return null;
  if (!config.prismaAi.multichannel && channel.id !== config.prismaAi.generalChannelId
      && (!channel.isThread() || channel.parentId !== config.prismaAi.generalChannelId)) return null;
  return channelAudience(channel);
}

const noBlocks: ReadonlySet<string> = new Set();

export function mayAcceptConversation(channel: GuildBasedChannel): boolean {
  const entry = cache.get(channel.guild.id);
  const blocks = entry && entry.expires > Date.now() ? entry.blocks : noBlocks;
  return eligibility(channel, blocks) !== null;
}

export async function authorizedAudience(channel: GuildBasedChannel): Promise<ChannelAudience | null> {
  try {
    const blocks = await blocksFor(channel.guild.id);
    const current = channel.guild.channels.cache.get(channel.id);
    return current ? eligibility(current, cache.get(channel.guild.id)?.blocks ?? blocks) : null;
  } catch (error) {
    console.error("[PRISMA-IA] Falha ao carregar política de canais:", error);
    return null;
  }
}

export function canReadPrismaChannel(channel: GuildBasedChannel, member: GuildMember, audience: ChannelAudience): boolean {
  const current = channel.guild.channels.cache.get(channel.id);
  const currentMember = channel.guild.members.cache.get(member.id) ?? member;
  if (audience.startsWith("adult-") && (!currentMember.roles.cache.some(role => role.name.trim() === "+18")
    || currentMember.roles.cache.some(role => role.name.trim() === "-18"))) return false;
  const required = isLiveOnlyGameChat(channel) ? [PermissionFlagsBits.ViewChannel]
    : [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];
  if (current?.type === ChannelType.GuildVoice) required.push(PermissionFlagsBits.Connect);
  return channel.guild.id === member.guild.id
    && current?.permissionsFor(currentMember)?.has(required, false) === true;
}

export function canSharePublicMemory(channel: GuildBasedChannel): boolean {
  if (isLiveOnlyGameChat(channel)) return false;
  const current = channel.guild.channels.cache.get(channel.id);
  const base = current?.isThread() ? current.parent : current;
  return !!base && "permissionOverwrites" in base
    && !base.permissionOverwrites.cache.some(overwrite =>
      overwrite.deny.any([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory], false))
    && !base.parent?.permissionOverwrites.cache.some(overwrite => overwrite.deny.has(PermissionFlagsBits.ViewChannel, false));
}

export function currentAudience(channel: GuildBasedChannel): ChannelAudience | null {
  const current = channel.guild.channels.cache.get(channel.id);
  const entry = cache.get(channel.guild.id);
  return current && entry && entry.expires > Date.now() ? eligibility(current, entry.blocks) : null;
}

export async function changeChannelBlock(
  guildId: string, channelId: string, block: boolean, onBlocked: () => void,
): Promise<boolean> {
  return withPrismaConversation(`channel-policy:${guildId}`, async () => {
    let updated: Set<string>;
    try {
      updated = await readGuildChannelBlocks(guildId);
    } catch (error) {
      cache.delete(guildId);
      throw error;
    }
    if (updated.has(channelId) === block) {
      cacheBlocks(guildId, updated);
      if (block) onBlocked();
      return false;
    }
    if (block) updated.add(channelId);
    else updated.delete(channelId);
    await writeGuildChannelBlocks(guildId, updated);
    cacheBlocks(guildId, updated);
    if (block) onBlocked();
    return true;
  });
}

export async function handlePrismaChannelCommand(
  interaction: ChatInputCommandInteraction,
  onBlocked: (guildId: string, channelId: string) => void,
): Promise<void> {
  if (!interaction.inCachedGuild() || !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    await interaction.reply({ content: "Este comando exige a permissão Gerenciar servidor.", flags: ["Ephemeral"] });
    return;
  }
  await interaction.deferReply({ flags: ["Ephemeral"] });
  const action = interaction.options.getSubcommand();
  try {
    if (action === "list") {
      const blocks = await blocksFor(interaction.guildId);
      const pages: string[] = [];
      for (const id of blocks) {
        const line = `<#${id}> (${id})\n`;
        if (!pages.length || pages.at(-1)!.length + line.length > 1900) pages.push("");
        pages[pages.length - 1] += line;
      }
      await interaction.editReply(pages[0] ?? "Nenhum canal bloqueado manualmente.");
      for (const content of pages.slice(1)) await interaction.followUp({ content, flags: ["Ephemeral"] });
      return;
    }
    const selected = interaction.options.getChannel("canal", true, prismaChannelTypes);
    const channel = interaction.guild.channels.cache.get(selected.id)
      ?? await interaction.guild.channels.fetch(selected.id).catch(() => null);
    if (!channel || channel.guild.id !== interaction.guildId) {
      await interaction.editReply("Selecione um canal deste servidor.");
      return;
    }
    const blocking = action === "block";
    const changed = await changeChannelBlock(interaction.guildId, channel.id, blocking, () => onBlocked(interaction.guildId, channel.id));
    const label = `<#${channel.id}>`;
    await interaction.editReply(blocking
      ? changed ? `${label} foi bloqueado para a conversa com a Prisma.` : `${label} já está bloqueado.`
      : !changed ? `${label} não tem bloqueio manual.`
        : await authorizedAudience(channel) ? `${label} foi desbloqueado.`
          : `Removi o bloqueio manual de ${label}, mas a política de canais ainda impede a conversa ali.`);
  } catch (error) {
    console.error("[PRISMA-IA] Falha no comando de canais:", error);
    await interaction.editReply("Não consegui acessar a configuração de canais agora.");
  }
}
