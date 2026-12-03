import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type Client } from "discord.js";
import path from "node:path";
import { config } from "./config.js";

const galleryEmojis: { empty?: string; full?: string; details?: string; trash?: string; warning?: string; instagram?: string; comment?: string } = {};
const verificationEmojis: { start?: string } = {};
const paginationEmojis: { previous?: string; next?: string } = {};
export const aiPanelEmojis: { birthday?: string; memory?: string; mention?: string; trash?: string; close?: string } = {};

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

export async function setupCustomEmojis(client: Client): Promise<void> {
  if (!config.guildId) {
    console.warn("[EMOJIS] DISCORD_GUILD_ID não definido; usando símbolos padrão.");
    return;
  }
  try {
    const guild = await client.guilds.fetch(config.guildId);
    const emojis = await guild.emojis.fetch();
    const ensure = async (name: string, file: string, reason: string): Promise<string | undefined> => {
      try {
        const emoji = emojis.find((emoji) => emoji.name === name)
          ?? await guild.emojis.create({ attachment: path.resolve("assets", file), name, reason });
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

    const [empty, full, details, trash, warning, instagram, comment, verificationStart, aiBirthday, aiMemory, aiMention, aiClose, paginationPrevious, paginationNext] = await Promise.all([
      ensure("coracao_vazio_galeria_v3", "heart.png", "Ícone branco da galeria"),
      ensure("coracao_cheio_galeria", "heart-fill.png", "Ícone branco da galeria"),
      ensure("icone_detalhes_branco", "line.png", "Ícone branco da galeria"),
      ensure("icone_lixo_branco", "trash.png", "Ícone branco da galeria"),
      ensure("icone_denuncia_branco", "sinal-de-aviso.png", "Ícone de denúncia da galeria"),
      ensure("icone_instagram", "instagram.png", "Ícone do botão de Instagram da galeria"),
      ensure("icone_comentar", "comente.png", "Ícone do botão de comentar da galeria"),
      ensure("verificacao_iniciar", "verificar.png", "Ícone do painel de verificação"),
      ensure("prisma_ai_aniversario", "bolo-de-queijo.png", "Ícone de aniversário da Prisma IA"),
      ensure("prisma_ai_memoria", "lasca.png", "Ícone do painel Prisma IA"),
      ensure("prisma_ai_mencao", "em.png", "Ícone do painel Prisma IA"),
      ensure("prisma_ai_fechar", "close.png", "Ícone de remover apelido da Prisma IA"),
      ensure("paginacao_voltar", "de-volta.png", "Ícone do botão de página anterior"),
      ensure("paginacao_proxima", "proximo.png", "Ícone do botão de próxima página"),
    ]);
    Object.assign(galleryEmojis, { empty, full, details, trash, warning, instagram, comment });
    Object.assign(verificationEmojis, { start: verificationStart });
    Object.assign(paginationEmojis, { previous: paginationPrevious, next: paginationNext });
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
    new ButtonBuilder().setCustomId(`moderacao:banir:${userId}`).setLabel("Banir").setEmoji("🚫").setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`moderacao:confiar:${userId}`).setLabel("Restaurar confiança").setEmoji("✅").setStyle(ButtonStyle.Success),
  );
}
