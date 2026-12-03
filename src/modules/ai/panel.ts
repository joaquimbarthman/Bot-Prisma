import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType, escapeMarkdown, GuildMember, ModalBuilder, SeparatorSpacingSize,
  TextInputBuilder, TextInputStyle, type APIComponentInContainer, type APIContainerComponent, type ButtonInteraction, type Interaction,
  type ModalSubmitInteraction,
} from "discord.js";
import { config } from "../../config.js";
import { aiPanelEmojis, previousPageEmoji, sendPanelWithEmojiFallback } from "../../emoji-manager.js";
import { panelDisplayFirstName } from "../../utils/panel-display-name.js";
import { backToPanelsMenu } from "../panel-navigation.js";
import { statedBirthday } from "./birthday.js";
import { clearOpenTopicsForUser } from "./participation.js";
import { cancelOtherUserTurns } from "./conversation-access.js";
import { sanitizeNickname } from "./personality.js";
import { withPrismaConversation } from "./runtime.js";
import { qualitativeRelationship, type PrismaRelationship } from "./state.js";
import { deletePrismaUserData, getPrismaState, getSettings, updateSettings, type UserSettings } from "./store.js";

const prefix = "prisma-ai:";

export function relationshipPercentage(relationship: PrismaRelationship): number {
  return Math.round((relationship.familiarity + relationship.warmth + relationship.trust + relationship.banter) / 4);
}

function progressBar(value: number): string {
  const filled = Math.round(Math.max(0, Math.min(100, value)) / 10);
  return `${"▰".repeat(filled)}${"▱".repeat(10 - filled)}`;
}

export function userWelcomeContainer(user: Identity): APIContainerComponent {
  const displayName = panelDisplayFirstName(user.displayName);
  return {
    type: ComponentType.Container,
    components: [{
      type: ComponentType.Section,
      components: [{ type: ComponentType.TextDisplay, content: `-# \u200b\n## Bem-vindo(a), ${displayName}!` }],
      accessory: {
        type: ComponentType.Thumbnail,
        media: { url: user.displayAvatarURL({ size: 256, forceStatic: true }) },
        description: `Avatar de ${user.displayName}`,
      },
    }, {
      type: ComponentType.Separator,
      divider: true,
      spacing: SeparatorSpacingSize.Small,
    }, {
      type: ComponentType.TextDisplay,
      content: "-# Acompanhe seu vínculo e personalize seu perfil.",
    }],
  };
}

function backToUserPanelContainer(): APIContainerComponent {
  return {
    type: ComponentType.Container,
    components: [{
      type: ComponentType.Section,
      components: [{ type: ComponentType.TextDisplay, content: "**Voltar ao painel**\n-# Retorne às suas configurações principais." }],
      accessory: new ButtonBuilder().setCustomId(prefix + "cancel").setLabel("Voltar").setEmoji(previousPageEmoji() ?? "↩️").setStyle(ButtonStyle.Secondary).toJSON(),
    }],
  };
}

function panelActionSection(title: string, subtitle: string, customId: string, label: string, style = ButtonStyle.Secondary, emoji?: string): APIComponentInContainer {
  const button = new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(style);
  if (emoji) button.setEmoji(emoji);
  return {
    type: ComponentType.Section,
    components: [{ type: ComponentType.TextDisplay, content: `**${title}**\n-# ${subtitle}` }],
    accessory: button.toJSON(),
  };
}

type Identity = Interaction["user"] | GuildMember;

function identity(interaction: Interaction): Identity {
  return interaction.member instanceof GuildMember ? interaction.member : interaction.user;
}

function card(component: APIComponentInContainer): APIContainerComponent {
  return { type: ComponentType.Container, components: [component] };
}

export function userPanelComponents(user: Identity, settings: UserSettings, relationship: PrismaRelationship, feedback?: string): APIContainerComponent[] {
  const score = relationshipPercentage(relationship);
  const label = qualitativeRelationship(relationship);
  return [
    userWelcomeContainer(user),
    card({ type: ComponentType.TextDisplay, content: `**${label[0].toLocaleUpperCase("pt-BR") + label.slice(1)}**\n-# ${progressBar(score)}　${score}%` }),
    card(panelActionSection("Apelido", settings.nickname ? escapeMarkdown(settings.nickname) : "Não definido", "prisma-ai:nickname", "Alterar", ButtonStyle.Primary, aiPanelEmojis.mention ?? "📧")),
    card(panelActionSection("Aniversário", settings.birthday || "Não informado", "prisma-ai:birthday", "Alterar", ButtonStyle.Secondary, aiPanelEmojis.birthday ?? "🎂")),
    card(panelActionSection("Apagar histórico", "Remove conversas salvas, memórias e vínculo.", "prisma-ai:clear-history", "Apagar", ButtonStyle.Danger, aiPanelEmojis.trash ?? "🗑️")),
    ...(feedback ? [card({ type: ComponentType.TextDisplay, content: feedback })] : []),
    backToPanelsMenu(),
  ];
}

async function userPanel(interaction: Interaction, feedback?: string): Promise<APIContainerComponent[]> {
  const user = identity(interaction);
  const [settings, state] = await Promise.all([getSettings(user.id), getPrismaState(user.id)]);
  return userPanelComponents(user, settings, state.relationship, feedback);
}

async function editUserPanel(interaction: ButtonInteraction | ModalSubmitInteraction, feedback?: string): Promise<void> {
  await sendPanelWithEmojiFallback(await userPanel(interaction, feedback), (components) =>
    interaction.editReply({ flags: ["IsComponentsV2"], components, allowedMentions: { parse: [] } }));
}

export async function openPrismaPanel(interaction: ButtonInteraction): Promise<void> {
  if (interaction.message.flags.has("Ephemeral")) await interaction.deferUpdate();
  else await interaction.deferReply({ flags: ["Ephemeral"] });
  await editUserPanel(interaction);
}

export async function handlePanelInteraction(interaction: Interaction): Promise<boolean> {
  if (!(interaction.isButton() || interaction.isModalSubmit()) || !interaction.customId.startsWith(prefix)) return false;
  if (!interaction.inGuild()) return false;
  const userId = interaction.user.id;
  const action = interaction.customId.slice(prefix.length);
  if (interaction.isButton() && (["profile-details", "privacy-details", "panel-back", "conversation-preferences"].includes(action) || action.startsWith("toggle-"))) {
    await interaction.deferUpdate();
    await editUserPanel(interaction);
    return true;
  }
  if (interaction.isButton() && (action === "nickname" || action === "birthday")) {
    const nickname = action === "nickname";
    const input = new TextInputBuilder().setCustomId("value")
      .setLabel(nickname ? "Como devo chamar você?" : "Dia e mês (DD/MM)")
      .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(nickname ? 32 : 5);
    if (!nickname) input.setPlaceholder("00/00");
    await interaction.showModal(new ModalBuilder().setCustomId(prefix + action + "-save")
      .setTitle(nickname ? "Seu apelido" : "Seu aniversário")
      .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input)));
    return true;
  }
  if (interaction.isButton() && action === "clear-history") {
    await sendPanelWithEmojiFallback([
      userWelcomeContainer(identity(interaction)),
      card(panelActionSection("Apagar histórico", "Isso apaga suas conversas salvas, memórias e o vínculo com a Prisma.",
        prefix + "erase-history", "Apagar", ButtonStyle.Danger, aiPanelEmojis.trash ?? "🗑️")),
      backToUserPanelContainer(),
    ], (components) => interaction.update({ components }));
    return true;
  }
  if (interaction.isButton() && (action === "erase-history" || action === "cancel")) {
    await interaction.deferUpdate();
    if (action === "erase-history") {
      await withPrismaConversation(userId, async () => {
        cancelOtherUserTurns(userId);
        await deletePrismaUserData(userId, "all");
        clearOpenTopicsForUser(userId);
      });
    }
    await editUserPanel(interaction, action === "erase-history" ? "Histórico, memórias e vínculo apagados." : undefined);
    return true;
  }
  if (interaction.isModalSubmit() && interaction.isFromMessage() && (action === "nickname-save" || action === "birthday-save")) {
    await interaction.deferUpdate();
    const input = interaction.fields.getTextInputValue("value").trim();
    const nickname = action === "nickname-save";
    const value = nickname ? sanitizeNickname(input) : /^\d{2}\/\d{2}$/.test(input) ? statedBirthday(`nasci ${input}`) : null;
    if (!value) {
      await editUserPanel(interaction, nickname ? "Informe um apelido válido." : "Informe uma data válida no formato DD/MM.");
      return true;
    }
    await withPrismaConversation(userId, () => updateSettings(userId, nickname ? { nickname: value } : { birthday: value }));
    await editUserPanel(interaction);
    return true;
  }
  if (interaction.isRepliable()) {
    await interaction.reply({ content: `Abra o menu atualizado em <#${config.panelsChannelId}>.`, flags: ["Ephemeral"] });
  }
  return true;
}
