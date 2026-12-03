import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, ComponentType, DiscordAPIError, OverwriteType,
  GuildMember, PermissionFlagsBits, PermissionsBitField, RESTJSONErrorCodes, SeparatorSpacingSize, SnowflakeUtil, UserSelectMenuBuilder,
  type APIComponentInContainer, type APIContainerComponent, type ButtonInteraction, type Guild,
  type Interaction, type OverwriteResolvable, type UserSelectMenuInteraction,
  type VoiceChannel, type VoiceState,
} from "discord.js";
import { config } from "../../config.js";
import { callPanelEmojis, galleryTrashEmoji, previousPageEmoji, sendPanelWithEmojiFallback } from "../../emoji-manager.js";
import { backToPanelsMenu } from "../panel-navigation.js";
import { panelDisplayFirstName } from "../../utils/panel-display-name.js";
import { CUSTOM_CALL_EMOJI, deleteCustomCallRecord, getCustomCall, getCustomCallByChannel, getCustomCallMembers, listCustomCalls, saveCustomCall, type CustomCall } from "./store.js";

const PREFIX = "custom-call:";
const JOIN_BOT_ROLE_ID = "1551806974885109930";
type JoinSession = { botId: string; joinedAt: number };
const joinSessions = new Map<string, JoinSession>();

function joinSessionKey(guildId: string, channelId: string): string { return `${guildId}:${channelId}`; }

export function messageDuringConfirmedJoin(createdAt: number, joinedAt: number, leftAt: number): boolean {
  return createdAt >= joinedAt && createdAt <= leftAt;
}

export async function handleCustomCallVoiceState(oldState: VoiceState, newState: VoiceState): Promise<void> {
  if (oldState.channelId === newState.channelId) return;
  const transitionAt = Date.now();
  const member = newState.member ?? oldState.member ?? await newState.guild.members.fetch(newState.id).catch(() => null);
  if (!member?.user.bot) return;
  if (oldState.channelId) {
    const key = joinSessionKey(oldState.guild.id, oldState.channelId);
    const session = joinSessions.get(key);
    if (session?.botId === oldState.id) {
      joinSessions.delete(key);
      const channel = oldState.channel;
      if (channel?.type === ChannelType.GuildVoice) {
        const leftAt = transitionAt;
        let before = SnowflakeUtil.generate({ timestamp: leftAt + 1 }).toString();
        while (true) {
          const page = await channel.messages.fetch({ limit: 100, before }).catch((error) => {
            console.error(`[CUSTOM-CALL] Falha ao consultar chat da call ${channel.id}:`, error);
            return null;
          });
          if (!page?.size) break;
          const messages = [...page.values()].sort((a, b) => b.createdTimestamp - a.createdTimestamp);
          for (const message of messages) {
            if (messageDuringConfirmedJoin(message.createdTimestamp, session.joinedAt, leftAt)) {
              await message.delete().catch((error) => console.error(`[CUSTOM-CALL] Falha ao apagar mensagem ${message.id}:`, error));
            }
          }
          if (page.size < 100 || messages.at(-1)!.createdTimestamp < session.joinedAt) break;
          before = messages.at(-1)!.id;
        }
      }
    }
  }
  if (member.roles.cache.has(JOIN_BOT_ROLE_ID) && newState.channelId && newState.channel?.type === ChannelType.GuildVoice && await getCustomCallByChannel(newState.guild.id, newState.channelId)) {
    joinSessions.set(joinSessionKey(newState.guild.id, newState.channelId), { botId: newState.id, joinedAt: transitionAt });
  }
}

type CallPanelInteraction = ButtonInteraction | UserSelectMenuInteraction;

const memberPermissions = { ViewChannel: true, Connect: true, Speak: true, ReadMessageHistory: true } as const;
const memberAccess = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak, PermissionFlagsBits.ReadMessageHistory];

export function buildCustomCallName(username: string): string {
  const name = username.replace(/[\r\n]/g, " ").trim().toLocaleLowerCase("pt-BR") || "usuario";
  return `${CUSTOM_CALL_EMOJI}・call ${name}`.slice(0, 100);
}

function textCard(content: string, row?: APIComponentInContainer): APIContainerComponent {
  return { type: ComponentType.Container, components: [{ type: ComponentType.TextDisplay, content }, ...(row ? [row] : [])] };
}

function actionCard(content: string, action: string, label: string, style = ButtonStyle.Secondary, emoji?: string): APIContainerComponent {
  const button = new ButtonBuilder().setCustomId(PREFIX + action).setLabel(label).setStyle(style);
  if (emoji) button.setEmoji(emoji);
  return { type: ComponentType.Container, components: [{
    type: ComponentType.Section,
    components: [{ type: ComponentType.TextDisplay, content }],
    accessory: button.toJSON(),
  }] };
}

function welcomeContainer(interaction: CallPanelInteraction): APIContainerComponent {
  const owner = interaction.member instanceof GuildMember ? interaction.member : interaction.user;
  return {
    type: ComponentType.Container,
    components: [{
      type: ComponentType.Section,
      components: [{ type: ComponentType.TextDisplay, content: `-# \u200b\n## Bem-vindo(a), ${panelDisplayFirstName(owner.displayName)}!` }],
      accessory: {
        type: ComponentType.Thumbnail,
        media: { url: owner.displayAvatarURL({ extension: "png", size: 256 }) },
        description: `Avatar de ${interaction.user.username}`,
      },
    }, {
      type: ComponentType.Separator, divider: true, spacing: SeparatorSpacingSize.Small,
    }, {
      type: ComponentType.TextDisplay, content: "-# Gerencie as configurações e controle quem pode acessar sua call.",
    }],
  };
}

function memberIds(channel: VoiceChannel): string[] {
  return [...channel.permissionOverwrites.cache.values()]
    .filter((overwrite) => overwrite.type === OverwriteType.Member
      && overwrite.id !== channel.client.user.id && overwrite.allow.has(memberAccess))
    .map((overwrite) => overwrite.id);
}

function membersCard(channel: VoiceChannel, ownerId: string): APIContainerComponent {
  const members = [...new Set([ownerId, ...memberIds(channel)])];
  const lines = Array.from({ length: Math.ceil(members.length / 4) }, (_, index) =>
    members.slice(index * 4, index * 4 + 4).map((id) => `<@${id}>`).join(", "));
  return textCard(`**Membros**\n${lines.join("\n")}`);
}

function backCard(channel: VoiceChannel): APIContainerComponent {
  return actionCard("**Voltar ao painel**\n-# Retorne às configurações da sua call.",
    `back:${channel.id}`, "Voltar", ButtonStyle.Secondary, previousPageEmoji() ?? "↩️");
}

function callPanel(channel: VoiceChannel | null, interaction: CallPanelInteraction, feedback?: string): APIContainerComponent[] {
  if (!channel) {
    return [
      actionCard("**Criar Call Personalizada**\n-# Você ainda não possui uma call criada.", "create", "Criar Call", ButtonStyle.Primary),
      backToPanelsMenu(),
    ];
  }
  return [
    welcomeContainer(interaction),
    textCard(`**Canal de voz**\n<#${channel.id}>`),
    membersCard(channel, interaction.user.id),
    actionCard("**Adicionar membro**\n-# Conceda acesso à sua call para uma pessoa.",
      `add:${channel.id}`, "Adicionar", ButtonStyle.Success, callPanelEmojis.add ?? "➕"),
    actionCard("**Remover membro**\n-# Retire o acesso de uma pessoa da sua call.",
      `remove:${channel.id}`, "Remover", ButtonStyle.Secondary, callPanelEmojis.remove ?? "✖️"),
    actionCard("**Apagar Call**\n-# Esta ação remove o canal de voz.",
      `delete:${channel.id}`, "Apagar", ButtonStyle.Danger, galleryTrashEmoji() ?? "🗑️"),
    ...(feedback ? [textCard(feedback)] : []),
    backToPanelsMenu(),
  ];
}

async function findVoiceChannel(guild: Guild, id: string): Promise<VoiceChannel | null> {
  try {
    const channel = await guild.channels.fetch(id, { force: true });
    return channel?.type === ChannelType.GuildVoice ? channel : null;
  } catch (error) {
    if (error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownChannel) return null;
    throw error;
  }
}

async function migrateLegacyCall(guild: Guild, call: CustomCall, channel: VoiceChannel): Promise<VoiceChannel> {
  if (!call.roleId) return channel;
  const owner = await guild.members.fetch(call.ownerId);
  const saved = await getCustomCallMembers(call.id);
  const priorRole = await guild.roles.fetch(call.roleId);
  const ids = new Set([owner.id, ...saved.map((member) => member.userId), ...(priorRole?.members.keys() ?? [])]);
  const overwrites = [...channel.permissionOverwrites.cache.values()]
    .filter((overwrite) => overwrite.id !== call.roleId && !ids.has(overwrite.id))
    .map(({ id, type, allow, deny }) => ({ id, type, allow: allow.bitfield, deny: deny.bitfield }));
  for (const id of ids) {
    const member = await guild.members.fetch(id).catch((error) => {
      if (error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownMember) return null;
      throw error;
    });
    if (!member || member.user.bot) continue;
    const prior = channel.permissionOverwrites.cache.get(id);
    const access = new PermissionsBitField(memberAccess).bitfield;
    overwrites.push({
      id, type: OverwriteType.Member,
      allow: (prior?.allow.bitfield ?? 0n) | access,
      deny: (prior?.deny.bitfield ?? 0n) & ~access,
    });
  }
  if (overwrites.length > 100) throw new Error("A call tem mais permissões do que o Discord aceita.");
  const updated = await channel.permissionOverwrites.set(overwrites, "Migrar acesso da call para permissões individuais");
  const name = buildCustomCallName(owner.user.username);
  if (updated.name !== name) await updated.setName(name);
  await priorRole?.delete("Migrar call para permissões individuais");
  await saveCustomCall({ ...call, roleId: null, emoji: CUSTOM_CALL_EMOJI, updatedAt: new Date().toISOString() });
  return updated.type === ChannelType.GuildVoice ? updated : channel;
}

async function getOwnedCall(guild: Guild, ownerId: string): Promise<{ call: CustomCall; channel: VoiceChannel } | null> {
  const call = await getCustomCall(guild.id, ownerId);
  if (!call) return null;
  const channel = await findVoiceChannel(guild, call.voiceChannelId);
  if (!channel) {
    if (call.roleId) await (await guild.roles.fetch(call.roleId))?.delete("Call personalizada sem canal");
    await deleteCustomCallRecord(call);
    return null;
  }
  if (call.roleId) return { call, channel: await migrateLegacyCall(guild, call, channel) };
  if (call.emoji !== CUSTOM_CALL_EMOJI) {
    const name = channel.name.replace(/^.*?・(?=call\s)/, `${CUSTOM_CALL_EMOJI}・`);
    if (name !== channel.name) await channel.setName(name);
    await saveCustomCall({ ...call, emoji: CUSTOM_CALL_EMOJI, updatedAt: new Date().toISOString() });
  }
  return { call, channel };
}

async function createCall(interaction: CallPanelInteraction, guild: Guild): Promise<VoiceChannel> {
  const category = await guild.channels.fetch(config.customCalls.categoryId);
  if (category?.type !== ChannelType.GuildCategory) throw new Error("Categoria de calls inválida.");
  const bot = interaction.client.user;
  const overwrites: OverwriteResolvable[] = [
    { id: guild.id, type: OverwriteType.Role, deny: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.ReadMessageHistory] },
    { id: interaction.user.id, type: OverwriteType.Member, allow: memberAccess },
    { id: bot.id, type: OverwriteType.Member, allow: [...memberAccess, PermissionFlagsBits.ManageMessages, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageRoles, PermissionFlagsBits.MoveMembers] },
  ];
  if (await guild.roles.fetch(JOIN_BOT_ROLE_ID)) {
    overwrites.push({ id: JOIN_BOT_ROLE_ID, type: OverwriteType.Role,
      allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect], deny: [PermissionFlagsBits.ReadMessageHistory] });
  }
  const channel = await guild.channels.create({
    name: buildCustomCallName(interaction.user.username),
    type: ChannelType.GuildVoice,
    parent: category,
    permissionOverwrites: overwrites,
  });
  const now = new Date().toISOString();
  try {
    await saveCustomCall({ id: crypto.randomUUID(), guildId: guild.id, ownerId: interaction.user.id,
      voiceChannelId: channel.id, roleId: null, emoji: CUSTOM_CALL_EMOJI, createdAt: now, updatedAt: now });
  } catch (error) {
    await channel.delete("Falha ao salvar a call personalizada").catch(console.error);
    throw error;
  }
  return channel;
}

async function editPanel(interaction: CallPanelInteraction, components: APIContainerComponent[]): Promise<void> {
  await sendPanelWithEmojiFallback(components, (panel) =>
    interaction.editReply({ components: panel, flags: ["IsComponentsV2"], allowedMentions: { parse: [] } }));
}

export async function openCallPanel(interaction: ButtonInteraction): Promise<void> {
  if (interaction.message.flags.has("Ephemeral")) await interaction.deferUpdate();
  else await interaction.deferReply({ flags: ["Ephemeral"] });
  const guild = interaction.guild;
  if (!guild) { await interaction.editReply("Abra este painel no servidor."); return; }
  const userId = interaction.user.id;
  await withCallLock(guild.id, userId, async () => {
    const current = await getOwnedCall(guild, userId);
    await editPanel(interaction, callPanel(current?.channel ?? null, interaction));
  });
}

const callQueues = new Map<string, Promise<unknown>>();

async function withCallLock(guildId: string, userId: string, operation: () => Promise<void>): Promise<void> {
  const key = `${guildId}:${userId}`;
  const next = (callQueues.get(key) ?? Promise.resolve()).catch(() => undefined).then(operation);
  callQueues.set(key, next);
  try { await next; }
  finally { if (callQueues.get(key) === next) callQueues.delete(key); }
}

export async function migrateCustomCalls(guild: Guild): Promise<void> {
  for (const call of await listCustomCalls(guild.id)) {
    if (!call.roleId && call.emoji === CUSTOM_CALL_EMOJI) continue;
    await withCallLock(guild.id, call.ownerId, async () => {
      await getOwnedCall(guild, call.ownerId);
    }).catch((error) => console.error(`[CUSTOM-CALL] Falha ao migrar a call ${call.voiceChannelId}:`, error));
  }
}

export async function handleCustomCallInteraction(interaction: Interaction): Promise<boolean> {
  if (!(interaction.isButton() || interaction.isUserSelectMenu() || interaction.isModalSubmit())
    || !interaction.customId.startsWith(PREFIX)) return false;
  const [action, expectedChannel] = interaction.customId.slice(PREFIX.length).split(":");
  const guild = interaction.guild;
  const userId = interaction.user.id;
  if (!guild || interaction.isModalSubmit() || (!expectedChannel && action !== "create")) {
    await interaction.reply({ content: `Abra o menu atualizado em <#${config.panelsChannelId}>.`, flags: ["Ephemeral"] });
    return true;
  }
  await interaction.deferUpdate();
  await withCallLock(guild.id, userId, async () => {
    const current = await getOwnedCall(guild, userId);
    const channel = current?.channel ?? null;
    if (action === "create" && interaction.isButton()) {
      await editPanel(interaction, callPanel(channel ?? await createCall(interaction, guild), interaction));
      return;
    }
    if (!channel || !current || channel.id !== expectedChannel) {
      await editPanel(interaction, callPanel(channel, interaction));
      return;
    }
    if (interaction.isButton() && (action === "add" || action === "remove")) {
      const label = action === "add" ? "Adicionar membros" : "Remover membros";
      const select = new UserSelectMenuBuilder().setCustomId(`${PREFIX}${action}-select:${channel.id}`)
        .setMinValues(1).setMaxValues(10).setPlaceholder(label);
      await editPanel(interaction, [
        welcomeContainer(interaction),
        membersCard(channel, userId),
        textCard(`**${label}**`, new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(select).toJSON()),
        backCard(channel),
      ]);
      return;
    }
    if (interaction.isUserSelectMenu() && (action === "add-select" || action === "remove-select")) {
      const adding = action === "add-select";
      const targets = [...interaction.users.values()].filter((target) => !target.bot && target.id !== userId);
      if (adding && channel.permissionOverwrites.cache.size + targets.filter((target) => !channel.permissionOverwrites.cache.has(target.id)).length > 100) {
        await editPanel(interaction, callPanel(channel, interaction, "A call chegou ao limite de permissões do Discord."));
        return;
      }
      for (const target of targets) {
        if (adding) {
          const member = await guild.members.fetch(target.id);
          if (channel.permissionOverwrites.cache.get(target.id)?.allow.has(memberAccess)) continue;
          await channel.permissionOverwrites.edit(member, memberPermissions);
        } else {
          if (!memberIds(channel).includes(target.id)) continue;
          await channel.permissionOverwrites.delete(target.id);
          if (guild.voiceStates.cache.get(target.id)?.channelId === channel.id) {
            await guild.voiceStates.cache.get(target.id)?.disconnect("Acesso à call removido")
              .catch((error) => console.error(`[CUSTOM-CALL] Permissão removida, mas não foi possível desconectar ${target.id}:`, error));
          }
        }
      }
      const updated = await findVoiceChannel(guild, channel.id);
      await editPanel(interaction, callPanel(updated, interaction));
      return;
    }
    if (action === "delete" && interaction.isButton()) {
      await editPanel(interaction, [
        welcomeContainer(interaction),
        actionCard("**Apagar Call Personalizada**\n-# Essa ação não pode ser desfeita.",
          `confirm-delete:${channel.id}`, "Apagar", ButtonStyle.Danger, galleryTrashEmoji() ?? "🗑️"),
        backCard(channel),
      ]);
      return;
    }
    if (action === "confirm-delete" && interaction.isButton()) {
      await channel.delete("Call personalizada apagada pelo dono");
      await deleteCustomCallRecord(current.call);
      await editPanel(interaction, callPanel(null, interaction));
      return;
    }
    await editPanel(interaction, callPanel(channel, interaction));
  });
  return true;
}
