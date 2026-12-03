import {
  ButtonBuilder, ButtonStyle, ChannelType, ComponentType, DiscordAPIError, GuildMember, PermissionFlagsBits, RESTJSONErrorCodes,
  type APIContainerComponent, type Client, type Interaction, type User,
} from "discord.js";
import { config } from "../config.js";
import { aiPanelEmojis, callPanelEmojis, sendPanelWithEmojiFallback } from "../emoji-manager.js";
import { openPrismaPanel, userWelcomeContainer } from "./ai/panel.js";
import { openCallPanel } from "./custom-calls/index.js";
import { panelsBackButtonId } from "./panel-navigation.js";
import { hasButtonWithCustomId } from "./reports/index.js";

const prismaButtonId = "panels:prisma";
const callButtonId = "panels:call";
const menuButtonId = "panels:open";
const priorControls = [menuButtonId, "prisma-ai:open", "custom-call:open"];

export function publicPanelsComponents(): APIContainerComponent[] {
  return [
    { type: ComponentType.Container, components: [
      { type: ComponentType.TextDisplay, content: "## PRISMA • PAINEIS\n-# Acesse os painéis disponíveis para você." },
    ] },
    { type: ComponentType.Container, components: [
      { type: ComponentType.MediaGallery, items: [{ media: { url: "https://i.imgur.com/Fh90X1i.jpg" } }] },
    ] },
    { type: ComponentType.Container, components: [{
      type: ComponentType.Section,
      components: [{ type: ComponentType.TextDisplay, content: "**Seus painéis**\n-# Abra o menu para escolher seu painel." }],
      accessory: new ButtonBuilder().setCustomId(menuButtonId).setLabel("Abrir painéis")
        .setEmoji(aiPanelEmojis.memory ?? "🧠").setStyle(ButtonStyle.Secondary).toJSON(),
    }] },
  ];
}

export function privatePanelsComponents(user: User | GuildMember, hasCallAccess: boolean): APIContainerComponent[] {
  const sections = [
    {
      text: "**Seu painel da Prisma**\n-# Acompanhe o vínculo e ajuste seu perfil.",
      button: new ButtonBuilder().setCustomId(prismaButtonId).setLabel("Abrir painel")
        .setEmoji(aiPanelEmojis.memory ?? "💾").setStyle(ButtonStyle.Secondary),
    },
    {
      text: "**Painel da sua call**\n-# Crie seu espaço ou gerencie uma call que já existe.",
      button: new ButtonBuilder().setCustomId(callButtonId).setLabel("Abrir painel")
        .setEmoji(callPanelEmojis.open ?? "🎵").setStyle(ButtonStyle.Success),
    },
  ];
  const controls: APIContainerComponent[] = (hasCallAccess ? sections : sections.slice(0, 1)).map(({ text, button }) => ({
    type: ComponentType.Container,
    components: [
      { type: ComponentType.Section, components: [{ type: ComponentType.TextDisplay, content: text }], accessory: button.toJSON() },
    ],
  }));
  return [userWelcomeContainer(user), ...controls];
}

export async function publishPanels(client: Client): Promise<void> {
  const channel = await client.channels.fetch(config.panelsChannelId);
  if (channel?.type !== ChannelType.GuildText) throw new Error("Canal de painéis inválido.");
  const components = publicPanelsComponents();
  const recent = await channel.messages.fetch({ limit: 100 });
  const own = recent.filter((message) => message.author.id === client.user?.id);
  const current = own.find((message) => message.components.some((component) =>
    [prismaButtonId, callButtonId, ...priorControls].some((id) => hasButtonWithCustomId(component, id))));
  if (current) await current.edit({ components, flags: ["IsComponentsV2"] });
  else await channel.send({ components, flags: ["IsComponentsV2"] });

  const everyone = channel.guild.roles.everyone;
  const everyonePermissions = channel.permissionOverwrites.cache.get(everyone.id);
  if (!everyonePermissions?.allow.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])
    || !everyonePermissions.deny.has(PermissionFlagsBits.SendMessages)) {
    await channel.permissionOverwrites.edit(everyone, {
      ViewChannel: true, ReadMessageHistory: true, SendMessages: false,
    }, { reason: "Tornar o painel da Prisma público para leitura" });
  }

  const previous = new Set([channel.id, config.prismaAi.panelChannelId, config.customCalls.panelChannelId]);
  for (const id of previous) {
    if (!id) continue;
    try {
      const oldChannel = id === channel.id ? channel : await client.channels.fetch(id);
      if (!oldChannel?.isTextBased() || oldChannel.isDMBased()) continue;
      const messages = id === channel.id ? recent : await oldChannel.messages.fetch({ limit: 100 });
      const obsolete = messages.filter((message) => message.author.id === client.user?.id && message.id !== current?.id
        && message.components.some((component) => [prismaButtonId, callButtonId, ...priorControls]
          .some((customId) => hasButtonWithCustomId(component, customId))));
      await Promise.all(obsolete.map((message) => message.delete()));
    } catch (error) {
      if (error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownChannel) continue;
      console.error(`[PAINÉIS] Falha ao retirar o painel antigo do canal ${id}:`, error);
    }
  }
}

export async function handlePanelsInteraction(interaction: Interaction): Promise<boolean> {
  if (interaction.isChatInputCommand() && interaction.commandName === "configurar-prisma") {
    await interaction.deferReply({ flags: ["Ephemeral"] });
    await publishPanels(interaction.client);
    await interaction.editReply(`Menu publicado em <#${config.panelsChannelId}>.`);
    return true;
  }
  if (!(interaction.isMessageComponent() || interaction.isModalSubmit()) || !interaction.inGuild()) return false;
  const { customId, member } = interaction;
  const isPanelButton = interaction.isButton() && interaction.channelId === config.panelsChannelId
    && ([menuButtonId, prismaButtonId, callButtonId].includes(customId)
      || (customId === panelsBackButtonId && interaction.message.flags.has("Ephemeral")));
  const isCallControl = customId.startsWith("custom-call:") || (isPanelButton && customId === callButtonId);
  if (!isPanelButton && !isCallControl) return false;

  const roleIds = member instanceof GuildMember ? [...member.roles.cache.keys()] : member.roles;
  const guild = interaction.guild;
  const illustriousRole = guild?.roles.cache.get(config.privilegedRoleIds[0]);
  const hasCallAccess = interaction.user.id === guild?.ownerId
    || interaction.memberPermissions.has(PermissionFlagsBits.Administrator)
    || config.privilegedRoleIds.some((roleId) => roleIds.includes(roleId))
    || (illustriousRole !== undefined && roleIds.some((roleId) => {
      const role = guild?.roles.cache.get(roleId);
      return role !== undefined && role.comparePositionTo(illustriousRole) > 0;
    }));
  if (isCallControl && !hasCallAccess) {
    await interaction.reply({
      content: "Este painel é exclusivo para Boosters, Ilustres, membros com cargo acima de Ilustres, administradores e o dono do servidor.",
      flags: ["Ephemeral"],
      allowedMentions: { parse: [] },
    });
    return true;
  }
  if (!isPanelButton || !interaction.isButton()) return false;
  if (interaction.customId === menuButtonId || interaction.customId === panelsBackButtonId) {
    const user = member instanceof GuildMember ? member : interaction.user;
    const menu = privatePanelsComponents(user, hasCallAccess);
    if (interaction.customId === panelsBackButtonId) {
      await interaction.deferUpdate();
      await sendPanelWithEmojiFallback(menu, (components) => interaction.editReply({ components, allowedMentions: { parse: [] } }));
    } else {
      await sendPanelWithEmojiFallback(menu, (components) =>
        interaction.reply({ components, flags: ["Ephemeral", "IsComponentsV2"], allowedMentions: { parse: [] } }));
    }
  } else if (interaction.customId === prismaButtonId) await openPrismaPanel(interaction);
  else if (interaction.customId === callButtonId) await openCallPanel(interaction);
  else return false;
  return true;
}
