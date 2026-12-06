import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType, DiscordAPIError, type APIContainerComponent, type Client } from "discord.js";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";

const galleryEmojis: { empty?: string; full?: string; details?: string; trash?: string; warning?: string; instagram?: string; comment?: string } = {};
const moderationEmojis: { block?: string; check?: string } = {};
const verificationEmojis: { start?: string; take?: string } = {};
const paginationEmojis: { previous?: string; next?: string } = {};
export const callPanelEmojis: { open?: string; add?: string; remove?: string } = {};
export const aiPanelEmojis: { birthday?: string; memory?: string; mention?: string; trash?: string; close?: string } = {};

export function verificationBlockEmoji(): string | undefined { return moderationEmojis.block; }
export function verificationCheckEmoji(): string | undefined { return moderationEmojis.check; }
export function verificationTakeEmoji(): string | undefined { return verificationEmojis.take; }

export function verificationStartEmoji(): string | undefined {
  return verificationEmojis.start;
}

export function verificationCloseEmoji(): string | undefined {
  return aiPanelEmojis.close;
}

export function reportWarningEmoji(): string | undefined {
  return galleryEmojis.warning;
}

export function galleryTrashEmoji(): string | undefined {
  return galleryEmojis.trash;
}

export function galleryCloseEmoji(): string | undefined {
  return aiPanelEmojis.close;
}

export function lfgCloseEmoji(): string | undefined {
  return aiPanelEmojis.close;
}

export function previousPageEmoji(): string | undefined { return paginationEmojis.previous; }
export function nextPageEmoji(): string | undefined { return paginationEmojis.next; }

export async function sendPanelWithEmojiFallback(
  components: APIContainerComponent[],
  send: (components: APIContainerComponent[]) => Promise<unknown>,
): Promise<void> {
  try {
    await send(components);
  } catch (error) {
    if (!(error instanceof DiscordAPIError) || !JSON.stringify(error.rawError).includes("COMPONENT_INVALID_EMOJI")) throw error;
    const fallback = components.map((container) => ({ ...container, components: container.components.map((component) => {
      if (component.type !== ComponentType.Section || component.accessory.type !== ComponentType.Button
        || !("emoji" in component.accessory) || !component.accessory.emoji?.id) return component;
      return { ...component, accessory: { ...component.accessory, emoji: undefined } };
    }) }));
    console.warn("[EMOJIS] O Discord rejeitou um emoji personalizado; reenviando o painel sem os ícones personalizados.");
    await send(fallback);
  }
}

export async function setupCustomEmojis(client: Client): Promise<void> {
  if (!config.guildId) {
    console.warn("[EMOJIS] DISCORD_GUILD_ID não definido; usando símbolos padrão.");
    return;
  }
  try {
    const guild = await client.guilds.fetch(config.guildId);
    const emojis = await guild.emojis.fetch();
    const ensure = async (name: string, file: string, reason: string, versionByContent = false): Promise<string | undefined> => {
      try {
        const filePath = path.resolve("assets", file);
        const attachment = versionByContent ? await readFile(filePath) : filePath;
        const emojiName = typeof attachment === "string" ? name
          : `${name}_${createHash("sha256").update(attachment).digest("hex").slice(0, 8)}`;
        const emoji = emojis.find((emoji) => emoji.name === emojiName && emoji.available !== false)
          ?? await guild.emojis.create({ attachment, name: emojiName, reason });
        if (emoji.available === false) {
          console.warn(`[EMOJIS] ${name} está indisponível; usando o símbolo padrão.`);
          return undefined;
        }
        return emoji.id;
      } catch (error) {
        console.warn(`[EMOJIS] Falha ao carregar ${name} (${file}); usando o símbolo padrão:`, error);
        return undefined;
      }
    };

    const [
      empty, full, details, trash, warning, instagram, comment, block, check, verificationStart, verificationTake,
      aiBirthday, aiMemory, aiMention, aiClose, paginationPrevious, paginationNext, callOpen, callAdd, callRemove,
    ] = await Promise.all([
      ensure("coracao_vazio_galeria", "heart.png", "Ícone de coração vazio da galeria", true),
      ensure("coracao_cheio_galeria", "heart-fill.png", "Ícone branco da galeria"),
      ensure("icone_detalhes_branco", "line.png", "Ícone branco da galeria"),
      ensure("icone_lixo_branco", "trash.png", "Ícone branco da galeria"),
      ensure("icone_denuncia_branco", "sinal-de-aviso.png", "Ícone de denúncia da galeria"),
      ensure("icone_instagram", "instagram.png", "Ícone do botão de Instagram da galeria"),
      ensure("icone_comentar", "comente.png", "Ícone do botão de comentar da galeria"),
      ensure("icone_banir_branco", "block.png", "Ícone de bloqueio"),
      ensure("icone_confiar_branco", "check.png", "Ícone de confirmação"),
      ensure("verificacao_iniciar", "verificar.png", "Ícone do painel de verificação"),
      ensure("prisma_ai_usuario", "do-utilizador.png", "Ícone de assumir a verificação"),
      ensure("prisma_ai_aniversario", "bolo-de-queijo.png", "Ícone de aniversário da Prisma IA"),
      ensure("prisma_ai_memoria", "lasca.png", "Ícone do painel Prisma IA"),
      ensure("prisma_ai_mencao", "em.png", "Ícone do painel Prisma IA"),
      ensure("prisma_ai_fechar", "close.png", "Ícone de remover apelido da Prisma IA"),
      ensure("paginacao_voltar", "de-volta.png", "Ícone do botão de página anterior"),
      ensure("paginacao_proxima", "proximo.png", "Ícone do botão de próxima página"),
      ensure("lfg_som_musical", "som-musical.png", "Ícone de abertura do painel de Call"),
      ensure("call_personalizada_adicionar", "mais.png", "Ícone de adicionar membro à call"),
      ensure("call_personalizada_remover", "minimize-o-sinal.png", "Ícone de remover membro da call"),
    ]);
    Object.assign(galleryEmojis, { empty, full, details, trash, warning, instagram, comment });
    Object.assign(moderationEmojis, { block, check });
    Object.assign(verificationEmojis, { start: verificationStart, take: verificationTake });
    Object.assign(paginationEmojis, { previous: paginationPrevious, next: paginationNext });
    Object.assign(callPanelEmojis, { open: callOpen, add: callAdd, remove: callRemove });
    Object.assign(aiPanelEmojis, { birthday: aiBirthday, memory: aiMemory, mention: aiMention, trash, close: aiClose });
  } catch (error) {
    console.error("[EMOJIS] Falha ao carregar ícones; usando símbolos padrão:", error);
  }
}

export function galleryButtons(likes: number, comments: number): ActionRowBuilder<ButtonBuilder>[] {
  const mainRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId("galeria:curtir").setLabel(` ${likes}`).setEmoji(likes > 0 ? galleryEmojis.full ?? "❤️" : galleryEmojis.empty ?? "🤍").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId("galeria:comentar").setLabel(` ${comments}`).setEmoji(galleryEmojis.comment ?? "💬").setStyle(ButtonStyle.Secondary),
  );
  mainRow.addComponents(new ButtonBuilder().setCustomId("galeria:instagram").setEmoji(galleryEmojis.instagram ?? "📷").setStyle(ButtonStyle.Secondary));
  mainRow.addComponents(new ButtonBuilder().setCustomId("galeria:detalhes").setEmoji(galleryEmojis.details ?? "📋").setStyle(ButtonStyle.Secondary));
  mainRow.addComponents(new ButtonBuilder().setCustomId("galeria:excluir").setEmoji(galleryEmojis.trash ?? "🗑️").setStyle(ButtonStyle.Danger));
  return [mainRow];
}

export function moderationButtons(userId: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`moderacao:banir:${userId}`).setLabel("Banir").setEmoji(verificationBlockEmoji() ?? "🚫").setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`moderacao:confiar:${userId}`).setLabel("Restaurar confiança").setEmoji(verificationCheckEmoji() ?? "✅").setStyle(ButtonStyle.Success),
  );
}
