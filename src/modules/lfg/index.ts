import path from "node:path";
import { ChannelType, type Client, type Message } from "discord.js";
import { config } from "../../config.js";
import { hasButtonWithCustomId } from "../reports/index.js";
import { LFG_GAMES, type LfgGameKey } from "./config.js";

const gameKeys = Object.keys(LFG_GAMES) as LfgGameKey[];
const gameEmojis = new Map<LfgGameKey, string>();
const linkPattern = /(?:\b[a-z][a-z\d+.-]*:\/\/|\b(?:mailto|tel):|\b(?:[\p{L}\d](?:[\p{L}\d-]*[\p{L}\d])?\.)+(?:[\p{L}]{2,63}|xn--[a-z\d-]+)(?![\p{L}\d-])|\b(?:\d{1,3}\.){3}\d{1,3}(?=[:/]))/iu;

export function mentionedGames(content: string, roleIds: ReadonlySet<string>): LfgGameKey[] {
  const normalized = content.normalize("NFD").replace(/\p{M}/gu, "");
  return gameKeys.filter((key) => {
    const game = LFG_GAMES[key];
    return roleIds.has(game.roleId) || game.pattern.test(normalized);
  });
}

export function isGameInvite(content: string, hasGame: boolean): boolean {
  const normalized = content.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/<[@#][!&]?\d+>/g, " ");
  if (/\b(?:como (?:se )?jogar|sabem? jogar)\b/.test(normalized)) return false;
  const looksForPlayers = /\b(?:alguem|quem|galera|pessoal|duo|parceir[oa]|companhia|time|squad)\b.{0,65}\b(?:jogar|joga|jogue|jogando|player)\b/s.test(normalized)
    || /\b(?:bora|vamo(?:s)?|partiu|afim de|a fim de)\s+(?:\w+\s+){0,3}jogar\b/.test(normalized)
    || /\b(?:procurando|buscando|preciso de|falta)\s+(?:\w+\s+){0,2}(?:alguem|duo|players?|squad|time)\b/.test(normalized);
  return looksForPlayers || (hasGame && /\b(?:bora|partiu|vamo(?:s)?|alguem (?:pra|para|topa|no|na)|quem topa)\b/.test(normalized));
}

export function hasGameChatLink(content: string): boolean {
  return linkPattern.test(content);
}

async function reactToGames(message: Message, games: LfgGameKey[]): Promise<void> {
  await Promise.all(games.map(async (key) => {
    const emoji = gameEmojis.get(key) ?? LFG_GAMES[key].fallback;
    await message.react(emoji).catch((error) => console.error(`[JOGAR] Falha ao reagir com o emoji de ${key}:`, error));
  }));
}

export async function handleGameChat(message: Message): Promise<boolean> {
  if (message.channelId !== config.lfg.channelId || !message.inGuild() || message.author.bot) return false;
  if (!message.content.trim() || message.attachments.size || message.stickers.size || message.embeds.length
    || message.poll || hasGameChatLink(message.content)) {
    await message.delete();
    return true;
  }
  await reactToGames(message, mentionedGames(message.content, new Set(message.mentions.roles.keys())));
  return false;
}

export async function redirectGameInvite(message: Message): Promise<boolean> {
  if (!message.inGuild() || message.channelId !== config.prismaAi.generalChannelId
    || message.channelId === config.lfg.channelId || !message.deletable) return false;

  const roleIds = new Set(message.mentions.roles.keys());
  const games = mentionedGames(message.content, roleIds);
  const hasPing = message.mentions.users.has(message.client.user.id)
    || message.mentions.everyone || games.some((key) => roleIds.has(LFG_GAMES[key].roleId));
  if (!hasPing || !isGameInvite(message.content, games.length > 0)) return false;

  const channel = await message.guild.channels.fetch(config.lfg.channelId);
  if (channel?.type !== ChannelType.GuildText) return false;

  const author = `<@${message.author.id}>`;
  const roles = games.map((key) => LFG_GAMES[key].roleId);
  const gameNames = games.map((key) => {
    const game = LFG_GAMES[key];
    return message.guild.roles.cache.has(game.roleId) ? `<@&${game.roleId}>` : game.name;
  });
  const gameText = gameNames.length ? gameNames.join(" ou ") : "alguma coisa";
  const invitations = [
    `Tem alguém aí? ${author} tá procurando companhia pra jogar ${gameText}.`,
    `Quem topa jogar ${gameText}? ${author} tá chamando!`,
    `Bora jogar ${gameText}? ${author} tá procurando companhia.`,
  ];
  const invite = await channel.send({
    content: invitations[Math.floor(Math.random() * invitations.length)],
    allowedMentions: { parse: [], users: [message.author.id], roles },
  });
  try {
    await message.delete();
  } catch (error) {
    await invite.delete().catch(() => undefined);
    throw error;
  }
  await reactToGames(invite, games);
  return true;
}

export async function startGameChat(client: Client<true>): Promise<void> {
  const [emojiResult, cleanupResult] = await Promise.allSettled([
    setupGameEmojis(client),
    removeLegacyPanel(client),
  ]);
  if (emojiResult.status === "rejected") console.error("[JOGAR] Falha ao carregar os emojis dos jogos:", emojiResult.reason);
  if (cleanupResult.status === "rejected") console.error("[JOGAR] Falha ao remover o painel antigo:", cleanupResult.reason);
}

async function setupGameEmojis(client: Client<true>): Promise<void> {
  const manager = client.application.emojis;
  const existing = await manager.fetch();
  for (const key of gameKeys) {
    const name = `jogar_${key}`;
    const emoji = existing.find((item) => item.name === name) ?? await manager.create({
      name,
      attachment: path.resolve("assets", "game-emojis", `${key}.png`),
    }).catch((error) => {
      console.error(`[JOGAR] Falha ao cadastrar o emoji de ${key}:`, error);
      return null;
    });
    if (emoji) gameEmojis.set(key, `${emoji.name}:${emoji.id}`);
  }
}

async function removeLegacyPanel(client: Client<true>): Promise<void> {
  const channel = await client.channels.fetch(config.lfg.channelId);
  if (channel?.type !== ChannelType.GuildText) return;
  const recent = await channel.messages.fetch({ limit: 100 });
  const panels = recent.filter((message) => message.author.id === client.user.id
    && message.components.some((component) => hasButtonWithCustomId(component, "lfg:create")));
  await Promise.all(panels.map((panel) => panel.delete()));
}
