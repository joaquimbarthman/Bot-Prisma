import { ActivityType, Events, PermissionFlagsBits, type Client, type Interaction, type Message, type Presence } from "discord.js";
import { config } from "../../config.js";
import { localModeration } from "../moderation/filter.js";
import { canChatWithPrisma, pronounFromRoles } from "./permissions.js";
import { handlePanelInteraction } from "./panel.js";
import { generateReply, rewriteOperatorRule, suppressUnrequestedSelfActivity, type ReplyContext } from "./provider.js";
import { addPrismaMessage, addSpontaneous, applyPrismaStateUpdate, checkSupabaseConnection, claimBirthdayGreetings, cleanupExpired, clearPrismaThought, deletePrismaUserData, forgetPrismaTopic, getPrismaState, getPrismaThought, getSettings, lastSpontaneousAt, listPrismaOperatorRules, recentHistory, savePrismaOperatorRule, setPrismaThought, spontaneousCountToday, updateSettings } from "./store.js";
import { getGuildConversationAccess, isPrismaUserRestricted, recordPrismaAbuse, setGuildConversationAccess, setPrismaUserRestriction, withPrismaConversation } from "./runtime.js";
import { learnFromInteraction } from "./learning.js";
import { buildPrismaPersonalContext, determineContextNeeds, publicGuildContext } from "./context-builder.js";
import { selectTopicContext, type ChannelContextMessage } from "./topic-context.js";
import { loadPrismaBehavior } from "./behavior.js";
import { asksAboutPrismaCreator } from "./creator.js";
import { needsMusicResearch, researchLyrics } from "./lyrics.js";
import { analyzeSocialTreatment } from "./social-reciprocity.js";
import { awardPrismaReplyBonus } from "../leveling/index.js";
import { statedBirthday } from "./birthday.js";
import { callsPrisma, invitesEveryoneReply, isPrismaFollowUp, isSeriousConversation, openTopicFromMessage, openTopics, clearOpenTopicsForUser } from "./participation.js";
import { placeEmojisAtSentenceEnd } from "./reply-format.js";
import { summarizeCompletedConversationDays } from "./daily-summary.js";
import { currentAudience, handlePrismaChannelCommand, isLiveOnlyGameChat, mayAcceptConversation } from "./channel-policy.js";
import { cancelChannelTurns, cancelOtherUserTurns, cancelRestrictedUserTurns, ConversationAccess, PrismaChannelUnavailable } from "./conversation-access.js";
import { conversationChannelKey, schedulePrismaTurn } from "./conversation-scheduler.js";
import { SpontaneousReservationLedger } from "./spontaneous-quota.js";
import { memoryOrigin, originPrefix } from "./context-origin.js";

const cooldowns = new Map<string, number>();
const complexCalculationRequests = new Map<string, number[]>();
const calculationWindowMs = 10 * 60_000;
const calculationRequestLimit = 4;
const lastReplies = new Map<string, { channelId: string; at: number }>();
const latestChannelMessages = new Map<string, Message<true>>();
const pendingInitiatives = new Map<string, { timer: NodeJS.Timeout; message: Message<true> }>();
const activeInitiativeChannels = new Set<string>();
const initiativeQuota = new SpontaneousReservationLedger();
const dayMs = 24 * 60 * 60_000;
const turnServices = {
  generateReply, getSettings, getPrismaState, getPrismaThought, listPrismaOperatorRules,
  buildPrismaPersonalContext, recentHistory, applyPrismaStateUpdate, addPrismaMessage, learnFromInteraction,
  updateSettings, deletePrismaUserData, forgetPrismaTopic,
};

export function startAiCleanup(client: Client): void {
  checkSupabaseConnection().catch((error) => console.error("[SUPABASE] Falha no teste de conexão:", error));
  let maintainingStorage = false;
  const maintainConversationStorage = async () => {
    if (maintainingStorage) return;
    maintainingStorage = true;
    try {
      if (config.prismaAi.enabled) {
        await summarizeCompletedConversationDays(client).catch((error) =>
          console.error("[PRISMA-MEMÓRIA] Falha no fechamento de conversas:", error));
      }
      await cleanupExpired();
    } finally {
      maintainingStorage = false;
    }
  };
  maintainConversationStorage().catch(console.error);
  setInterval(() => {
    maintainConversationStorage().catch(console.error);
  }, 60 * 60_000).unref();
  setInterval(() => {
    for (const [id, at] of cooldowns) if (Date.now() - at >= config.prismaAi.userCooldownSeconds * 1000) cooldowns.delete(id);
    for (const [id, reply] of lastReplies) if (Date.now() - reply.at >= 75_000) lastReplies.delete(id);
    for (const [id, topic] of openTopics) if (Date.now() - topic.at > 7 * dayMs) openTopics.delete(id);
    for (const [id, message] of latestChannelMessages) if (Date.now() - message.createdTimestamp > 5 * 60_000) latestChannelMessages.delete(id);
  }, 60_000).unref();
  const greetBirthdays = async () => {
    if (!config.prismaAi.enabled || !config.prismaAi.generalChannelId) return;
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: config.prismaAi.timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(new Date());
    const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
    if (part("hour") !== "12") return;
    const date = `${part("year")}-${part("month")}-${part("day")}`;
    const dayMonth = `${part("day")}/${part("month")}`;
    const channel = await client.channels.fetch(config.prismaAi.generalChannelId).catch(() => null);
    if (!channel?.isSendable() || channel.isDMBased()) return;
    for (const id of await claimBirthdayGreetings(date, dayMonth)) {
      if (await isPrismaUserRestricted(channel.guild.id, id)) continue;
      const member = await channel.guild.members.fetch(id).catch(() => null);
      if (!member) continue;
      const settings = await getSettings(id);
      if (!settings.publicBirthday || settings.birthday !== dayMonth) continue;
      const name = member.displayName.replace(/[@<>`]/g, "");
      await channel.send({ content: `feliz aniversário, ${name}! espero q seu dia tenha mais bolo que obrigação kkk 🎂`, allowedMentions: { parse: [] } }).catch((error) => console.error("[PRISMA-IA] Falha na saudação de aniversário:", error));
    }
  };
  greetBirthdays().catch(console.error);
  setInterval(() => greetBirthdays().catch(console.error), 60_000).unref();
  client.on(Events.PresenceUpdate, (previous, current) => {
    const game = current.activities.find((activity) => activity.type === ActivityType.Playing);
    if (!game || previous?.activities.some((activity) => activity.type === ActivityType.Playing && activity.name === game.name)) return;
    const message = [...latestChannelMessages.values()].find((item) => item.author.id === current.userId
      && item.guildId === current.guild?.id && Date.now() - item.createdTimestamp < 120_000
      && normalized(item.content).includes(normalized(game.name)));
    if (message) queueInitiative(message, "activity", game.name);
  });
  getPrismaThought(config.prismaAi.operatorUserId)
    .then((thought) => applyPrismaThought(client, thought))
    .catch((error) => console.error("[PRISMA-IA] Falha ao restaurar pensamento:", error));
}

function applyPrismaThought(client: Client, thought: string | null): void {
  client.user?.setPresence({
    activities: thought ? [{ name: thought, state: thought, type: ActivityType.Custom }] : [],
    status: "online",
  });
}

function normalized(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function asksAboutActivity(content: string): boolean {
  const value = normalized(content);
  return /\b(?:o que|oq|que)\b.{0,32}\b(?:fazendo|jogando|ouvindo|escutando|assistindo|vendo)\b/.test(value)
    || /\b(?:qual|que)\s+(?:jogo|atividade|musica|música)\b/.test(value)
    || /\b(?:estou|to|tô|esta|está|ta|tá)\s+(?:fazendo|jogando|ouvindo|escutando|assistindo|vendo)\b/.test(value)
    || /\b(?:na|em|da)\s+minha\s+atividade\b/.test(value)
    || /\b(?:sabe|consegue|consegue ver|tem como saber|da pra saber|d[aá] para saber|adivinha|me diz|me fala)\b.{0,32}\b(?:o que|qual|minha atividade|estou|to|tô)\b.{0,24}\b(?:faço|fazendo|jogando|ouvindo|assistindo|vendo|atividade|jogo|musica|música)\b/.test(value)
    || /\b(?:qual|que)\s+(?:e|é)\s+(?:a\s+)?minha\s+atividade\b/.test(value)
    || /\b(?:o que|oq|que)\s+(?:eu\s+)?(?:ando|t[oô]|estou)\s+(?:fazendo|jogando|ouvindo|assistindo)\b/.test(value);
}

function asksWhatPrismaIsDoing(content: string): boolean {
  const value = normalized(content);
  return /\b(?:o que|oq|que)\s+(?:(?:voce|vc)\s+)?(?:esta|ta|anda)\s+fazendo\b/.test(value)
    || /\bfazendo\s+(?:o que|oq)\b/.test(value)
    || /\b(?:voce|vc)\s+(?:esta|ta|anda)\s+(?:fazendo|jogando|ouvindo|assistindo)\b/.test(value);
}

function isDirectBotInsult(content: string, botId?: string): boolean {
  let value = normalized(content).replace(botId ? new RegExp(`<@!?${botId}>`, "g") : /$^/, "").replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
  const insult = "(?:burro|burra|idiota|inutil|lerdo|lerda|lixo|otario|otaria|fracassado|fracassada|chato|chata|horrivel|ruim|bosta)";
  return new RegExp(`^(?:seu|sua)?\\s*${insult}$|\\b(?:prisma|voce|vc|tu)\\s+(?:(?:e|eh|ta)\\s+)?(?:um|uma)?\\s*(?:seu|sua)?\\s*${insult}\\b`).test(value);
}

function prismaAbuseLevel(content: string, botId: string): 1 | 2 | undefined {
  const text = normalized(content).replace(new RegExp(`<@!?${botId}>`, "g"), "prisma")
    .replace(/^prisma[\s,!:.-]+|[\s,!:.-]+prisma[.!?]*$/g, "").trim();
  if (/^(?:(?:voce|vc|tu)\s+(?:deve|tem que|precisa)\s+)?(?:se mata(?:r)?|vai se matar|mate-se|se mate)(?:\s+agora)?[.!]*$/.test(text)) return 2;
  if (/^(?:(?:voce|vc|tu)\s+(?:e|eh)\s+(?:(?:um|uma)\s+)?)?(?:(?:seu|sua)\s+)?(?:idiota|inutil|lixo|otari[oa]|fracassad[oa]|burr[oa]|bosta)[.!]*$/.test(text)) return 1;
}

function exceedsCalculationLimit(message: Message<true>, botId: string): boolean {
  const text = normalized(message.content.replace(new RegExp(`<@!?${botId}>`, "g"), ""));
  const operations = text.match(/(?:\d|\))\s*(?:[+−*×÷/^]|-(?=\s*\d))\s*(?=\d|\()/g) ?? [];
  const multiStepExpression = operations.length >= 3 && operations.some(operation => /[*×÷/^]/.test(operation));
  const asksToCalculate = /\b(?:calcula|calcule|resolve|resolva|determine|encontre|quanto (?:da|vale|e)|qual (?:e|o|a))\b/.test(text);
  const complexTopic = /\b(?:integra(?:l|is)|derivad[ao]s?|logaritmos?|equaca[oe]s? diferencia(?:l|is)|sistema de equacoes|determinante|matriz|matrizes|autovalor(?:es)?)\b/.test(text);
  if (!multiStepExpression && !(asksToCalculate && complexTopic)) return false;

  const key = `${message.guildId}:${message.author.id}`;
  const now = Date.now();
  const requests = (complexCalculationRequests.get(key) ?? []).filter(at => now - at < calculationWindowMs);
  requests.push(now);
  if (requests.length >= calculationRequestLimit) {
    complexCalculationRequests.delete(key);
    return true;
  }
  remember(complexCalculationRequests, key, requests);
  return false;
}

function requestsMemorySetting(content: string): boolean | null {
  if (/\b(?:n|n[aã]o|pare de|deixa de)\b.{0,35}\b(?:guard(?:ar|e)|salv(?:ar|e)|lembr(?:ar|e)|memorizar)\b.{0,30}\b(?:conversas?|mensage(?:m|ns)|coisas?|dados?)\b/i.test(content)) return false;
  if (/\b(?:pode|volta a|come[cç]a a|ative|ativa)\b.{0,30}\b(?:guardar|salvar|lembrar|memorizar)\b/i.test(content)) return true;
  return null;
}

function requestedNickname(content: string): string | null {
  const match = content.match(/(?:quero\s+(?:que\s+)?(?:você|voce|vc)\s+me\s+cham(?:e|ando)\s+de|(?:pode\s+)?me\s+cham(?:a|e)\s+de|pode\s+me\s+chamar\s+de)\s+["']?([^\n.!?]{2,32})["']?/i);
  const nickname = match?.[1]?.replace(/\s+(?:por favor|pfv|please|ok|né|ne|agora|daqui em diante)\s*$/i, "").trim();
  return nickname && !/@(?:everyone|here)|<@|https?:\/\//i.test(nickname) ? nickname : null;
}

export function operatorRuleFromMessage(content: string): string | null {
  const text = content.replace(/\s+/g, " ").trim();
  const startsWithTrigger = text.match(/^(?:prisma\s*[,!:.-]?\s*)?lembre\s+disso\b\s*[:,-]?\s*(.+)$/i);
  const endsWithTrigger = text.match(/^(.+?)\s*(?:[,;:—-]\s*|\s+)(?:prisma\s*[,!:.-]?\s*)?lembre\s+disso[.!?]*$/i);
  const instruction = (startsWithTrigger?.[1] ?? endsWithTrigger?.[1] ?? "").replace(/\s+/g, " ").trim();
  if (instruction.length < 5 || instruction.length > 350) return null;
  return instruction;
}

function requestsDirectMention(content: string): boolean {
  const text = normalized(content);
  return /\b(?:chama|chame|marca|marque|menciona|mencione|convida|convide|avisa|avise|manda|mande|envia|envie|escreve|escreva|fala|fale|diz|diga|pergunta|pergunte|responde|responda|cumprimenta|cumprimente|sauda|saude|interage|interaja)\b/i.test(text)
    || /\b(?:de|da)\s+(?:um\s+)?(?:oi|ola|bom dia|boa tarde|boa noite|boas?\s+vindas?)\b/i.test(text)
    || /\b(?:puxa|puxe|inicia|inicie|comeca|comece)\b.{0,45}\b(?:assunto|conversa|papo)\b.{0,45}\b(?:com|pro|pra|para)\b/i.test(text)
    || /\b(?:conversa|fale|fala|interage|interaja)\s+(?:ai\s+)?(?:com|pro|pra)\b/i.test(text);
}

function requestsContextualMention(content: string): boolean {
  if (!/<@!?\d+>/.test(content)) return false;
  const text = normalized(content);
  return /\b(?:o que|oq|qual|como)\b.{0,100}\b(?:acha|achou|opin(?:a|i)|pensa|pensou|avalia|avaliou)\b/i.test(text)
    || /\b(?:acha|achou|opin(?:a|i)|pensa|pensou|avalia|avaliou|concorda|discorda)\b.{0,120}\b(?:disse|falou|comentou|mandou|assunto|ideia|opiniao)\b/i.test(text)
    || /\b(?:sobre|do|da)\b.{0,80}<@!?\d+>.{0,80}\b(?:disse|falou|comentou|mandou)\b/i.test(content);
}

function requestedPlainUsernames(content: string): string[] {
  if (!requestsDirectMention(content)) return [];
  return [...content.matchAll(/(?:^|[^<\w])@([a-z0-9_.]{2,32})/gi)]
    .map((match) => match[1])
    .filter((name) => !/^(?:everyone|here)$/i.test(name))
    .filter((name, index, values) => values.indexOf(name) === index)
    .slice(0, 3);
}

export function requestsGreetingToSpeaker(content: string): boolean {
  return /\b(?:de|da|diga|diz|fale|fala|manda|mande)\s+(?:um\s+)?(?:oi+|ola|bom dia|boa tarde|boa noite)\s+(?:pra|para|a)\s+mim\b/u.test(normalized(content));
}

export function requestedRecipientUsernames(content: string): string[] {
  if (!requestsDirectMention(content)) return [];
  return [...content.matchAll(/\b(?:para|pra|pro)\s+\*{0,2}(?:@|(?!(?:mim|voce|você|vc|ele|ela|eles|elas|nos|nós|gente|todo|todos|geral)\b))([a-z0-9_][a-z0-9_.]{1,31})(?![a-z0-9_.])/gi)]
    .map((match) => match[1])
    .map((name) => name.replace(/\.+$/, ""))
    .filter((name, index, values) => values.indexOf(name) === index)
    .slice(0, 3);
}

export function includeRequestedRecipient(answer: string, recipient: string | undefined, recipientName?: string): string {
  if (!recipient) return answer;
  const hasRecipient = answer.includes(recipient) || (!!recipientName && answer.toLocaleLowerCase("pt-BR").includes(recipientName.toLocaleLowerCase("pt-BR")));
  if (hasRecipient) return answer;
  const greeting = /^(oi+|eai|ol[aá])\b[,!]?\s*/i;
  return greeting.test(answer)
    ? answer.replace(greeting, (value) => `${value}${recipient}, `)
    : `${recipient}, ${answer}`;
}

export type CurrentTurnContext = {
  speakerId: string;
  speakerName: string;
  explicitlyMentionedUserIds: string[];
  allowedMentionIds: string[];
  replyToUserId?: string;
  replyToMessageId?: string;
};

export function createCurrentTurnContext(speakerId: string, speakerName: string, mentionedIds: Iterable<string>, botId?: string, replyToMessageId?: string): CurrentTurnContext {
  const allowedMentionIds = allowedMentionIdsForMessage(mentionedIds, botId);
  const safeSpeakerName = speakerName.replace(/[@<>`#\r\n]/g, "").replace(/\s+/g, " ").trim().slice(0, 80) || "usuário atual";
  return { speakerId, speakerName: safeSpeakerName, explicitlyMentionedUserIds: [...allowedMentionIds], allowedMentionIds: [...allowedMentionIds], replyToMessageId };
}

export function explicitlyRequestedMentionUserIds(
  content: string,
  mentionedUserIds: Iterable<string>,
  botId?: string,
  authorId?: string,
): string[] {
  if (!requestsDirectMention(content) && !requestsContextualMention(content)) return [];
  const rawMentionIds = [...content.matchAll(/<@!?(\d{1,25})>/g)].map((match) => match[1]);
  return [...new Set([...mentionedUserIds, ...rawMentionIds])]
    .filter((userId) => userId !== botId && userId !== authorId);
}

export function contextUserIdsForNames(channelExcerpt?: string): string[] {
  if (!channelExcerpt) return [];
  return [...new Set([...channelExcerpt.matchAll(/\[autor_id=(\d{1,25})\]/g)].map((match) => match[1]))].slice(0, 25);
}

export function allowedMentionIdsForMessage(mentionedIds: Iterable<string>, botId?: string): string[] {
  return [...new Set(mentionedIds)]
    .filter((id) => /^\d{1,25}$/.test(id) && id !== botId)
    .slice(0, 25);
}

async function resolveRequestedMentions(message: Message, requestedIds: string[]): Promise<{ allowedMentionUserIds: string[]; unmentionableUsers: Array<{ id: string; username: string }> }> {
  const allowedMentionUserIds: string[] = [];
  const unmentionableUsers: Array<{ id: string; username: string }> = [];
  for (const userId of requestedIds) {
    const member = message.guild?.members.cache.get(userId) ?? await message.guild?.members.fetch(userId).catch(() => null);
    const username = member?.user.username ?? message.mentions.users.get(userId)?.username ?? "essa pessoa";
    if (member && !member.user.bot) allowedMentionUserIds.push(userId);
    else unmentionableUsers.push({ id: userId, username });
  }
  return { allowedMentionUserIds, unmentionableUsers };
}

async function resolveContextUserNames(message: Message, userIds: string[]): Promise<Array<{ id: string; username: string }>> {
  const users: Array<{ id: string; username: string }> = [];
  for (const userId of userIds.slice(0, 25)) {
    const member = message.guild?.members.cache.get(userId) ?? await message.guild?.members.fetch(userId).catch(() => null);
    if (member) users.push({ id: userId, username: member.displayName || member.user.username });
  }
  return users;
}

async function fetchChannelContext(message: Message): Promise<ChannelContextMessage[]> {
  const fetched = await message.channel.messages.fetch({ limit: 100, before: message.id }).catch(() => null);
  if (!fetched) return [];
  return [...fetched.values()].reverse().map((item) => ({
    id: item.id,
    authorId: item.author.id,
    authorName: item.member?.displayName ?? item.author.username,
    content: item.cleanContent,
    createdAt: item.createdTimestamp,
    replyToId: item.reference?.messageId,
  }));
}

export function temporaryHistoryFromMessages(messages: Array<{ authorId: string; content: string; createdAt: Date }>, userId: string, botId: string, channelId: string): import("./store.js").HistoryItem[] {
  return messages.filter((item) => item.authorId === userId || item.authorId === botId)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .slice(-12)
    .map((item) => ({ discordId: userId, channelId, role: item.authorId === botId ? "assistant" as const : "user" as const, content: item.content, createdAt: item.createdAt.toISOString() }));
}

async function recentChannelContext(message: Message): Promise<string> {
  const records = await fetchChannelContext(message);
  return selectTopicContext(records.filter(item => item.createdAt >= message.createdTimestamp - dayMs), message.cleanContent);
}

export function isRealEveryoneMention(content: string, mentionsEveryone: boolean): boolean {
  return mentionsEveryone && /(^|\s)@everyone\b/i.test(content);
}

function remember<K, V>(map: Map<K, V>, key: K, value: V, limit = 10_000): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
}

function localKey(message: Message<true>): string {
  const parentId = message.channel.isThread() ? message.channel.parentId : "";
  return `${conversationChannelKey(message.guildId, message.channelId)}${parentId ?? ""}:${message.author.id}`;
}

function invalidateChannel(guildId: string, channelId: string): void {
  cancelChannelTurns(guildId, channelId);
  for (const [key, message] of latestChannelMessages) {
    if (message.guildId !== guildId || (message.channelId !== channelId &&
        (!message.channel.isThread() || message.channel.parentId !== channelId))) continue;
    latestChannelMessages.delete(key);
  }
  for (const [key, { message, timer }] of pendingInitiatives) {
    if (message.guildId !== guildId || (message.channelId !== channelId &&
        (!message.channel.isThread() || message.channel.parentId !== channelId))) continue;
    clearTimeout(timer);
    pendingInitiatives.delete(key);
  }
  for (const map of [cooldowns, lastReplies, openTopics]) {
    for (const key of map.keys()) {
      const [server, channel, parent] = key.split(":");
      if (server === guildId && (channel === channelId || parent === channelId)) map.delete(key);
    }
  }
}

export async function handleAiMessage(client: Client, message: Message, services: Partial<typeof turnServices> = {}): Promise<boolean> {
  if (!config.prismaAi.enabled || !client.user || !message.inGuild() || !message.member || message.author.bot || !message.content) return false;
  if (!mayAcceptConversation(message.channel)) return false;
  const access = new ConversationAccess(message.channel, message.member);
  const channelKey = conversationChannelKey(message.guildId, message.channelId);
  try {
    return await schedulePrismaTurn(channelKey, async () => {
      if (!await access.start()) return false;
      remember(latestChannelMessages, channelKey, message);
      try {
        return await processAiMessage(client, message, access, { ...turnServices, ...services });
      } catch (error) {
        if (access.signal.aborted || error instanceof PrismaChannelUnavailable) return false;
        await access.reply(message, {
          content: "Não consegui responder agora. A equipe foi avisada sobre o erro.",
          allowedMentions: { parse: [], repliedUser: false },
        }).catch(() => undefined);
        throw error;
      }
    }, message.id) ?? false;
  } finally {
    access.dispose();
  }
}

type Initiative = "spontaneous" | "activity" | "absence";
const initiativePreference = { spontaneous: "spontaneousInteractions", activity: "activityComments", absence: "topicFollowUps" } as const;

function queueInitiative(message: Message<true>, mode: Initiative, detail?: string): void {
  if (isLiveOnlyGameChat(message.channel)) return;
  const key = conversationChannelKey(message.guildId, message.channelId);
  if (!currentAudience(message.channel) || (!pendingInitiatives.has(key) && pendingInitiatives.size >= 128)) return;
  clearTimeout(pendingInitiatives.get(key)?.timer);
  const timer = setTimeout(() => {
    pendingInitiatives.delete(key);
    sendInitiative(message, mode, detail).catch((error) => console.error("[PRISMA-IA] Falha na participação espontânea:", error));
  }, mode === "activity" ? 20_000 : 4_000);
  pendingInitiatives.set(key, { timer, message });
  timer.unref();
}

async function sendInitiative(message: Message<true>, mode: Initiative, detail?: string): Promise<void> {
  if (!message.member) return;
  const id = message.author.id;
  const channelKey = conversationChannelKey(message.guildId, message.channelId);
  const quotaKey = "global:initiative";
  const localTopicKey = localKey(message);
  const channelQuota = `channel:${message.channelId}`;
  const stillRelevant = () => latestChannelMessages.get(channelKey)?.id === message.id
    && !isSeriousConversation(message.content)
    && (mode !== "activity" || message.guild.presences.cache.get(id)?.activities.some((activity) => activity.type === ActivityType.Playing && activity.name === detail))
    && (mode !== "absence" || openTopics.get(localTopicKey)?.text === detail);
  if (!stillRelevant() || activeInitiativeChannels.has(channelKey) || message.reference || message.mentions.users.size) return;
  const access = new ConversationAccess(message.channel, message.member);
  activeInitiativeChannels.add(channelKey);
  try {
    await schedulePrismaTurn(channelKey, async () => {
      if (!await access.start() || !stillRelevant()) return;
      const [settings, lastUser, lastChannel] = await Promise.all([getSettings(id), lastSpontaneousAt(id), lastSpontaneousAt(channelQuota)]);
      if (!settings[initiativePreference[mode]] || (mode === "absence" && !settings.memoryEnabled)
        || Date.now() - lastUser < dayMs || Date.now() - lastChannel < 30 * 60_000 || !message.member
        || !canChatWithPrisma(message.member, new Date(), await getGuildConversationAccess(message.guildId))) return;
      const reserved = await initiativeQuota.reserve(quotaKey, config.prismaAi.dailySpontaneousLimit,
        () => spontaneousCountToday(quotaKey, config.prismaAi.timezone));
      if (!reserved) return;
      try {
        const [state, excerpt] = await Promise.all([getPrismaState(id), recentChannelContext(message)]);
        if (!stillRelevant()) return;
        const generated = await generateReply(id, settings, state, [], message.cleanContent, {
          mode, channelExcerpt: excerpt, currentAuthorName: message.member.displayName,
          activityDescription: mode === "activity" ? `jogando ${detail}` : undefined,
          pendingTopic: mode === "absence" ? detail : undefined,
        }, access);
        if (!generated.reply || generated.messageUnderstanding.confidence < 0.8 || generated.messageUnderstanding.needsClarification || localModeration(generated.reply).flagged) return;
        await withPrismaConversation(id, async () => {
          const current = await getSettings(id);
          if (!stillRelevant() || !current[initiativePreference[mode]] || (mode === "absence" && !current.memoryEnabled)
            || Date.now() - await lastSpontaneousAt(id) < dayMs
            || !message.member || !canChatWithPrisma(message.member, new Date(), await getGuildConversationAccess(message.guildId))) return;
          await access.check();
          await addSpontaneous(quotaKey);
          await addSpontaneous(id);
          await addSpontaneous(channelQuota);
          await access.reply(message, { content: placeEmojisAtSentenceEnd(generated.reply), allowedMentions: { parse: [], repliedUser: false } });
          if (latestChannelMessages.get(channelKey)?.id === message.id) latestChannelMessages.delete(channelKey);
          if (mode === "absence") openTopics.delete(localTopicKey);
        });
      } finally {
        initiativeQuota.release(quotaKey);
      }
    });
  } catch (error) {
    if (!access.signal.aborted && !(error instanceof PrismaChannelUnavailable)) throw error;
  } finally {
    access.dispose();
    activeInitiativeChannels.delete(channelKey);
  }
}

async function processAiMessage(client: Client, message: Message<true>, access: ConversationAccess, services: typeof turnServices): Promise<boolean> {
  if (!config.prismaAi.enabled || !client.user || !message.inGuild() || !message.member || message.author.bot || !message.content) return false;
  const key = localKey(message);
  const origin = { guildId: message.guildId, channelId: message.channelId, audience: access.audience! };
  const liveOnly = isLiveOnlyGameChat(message.channel);
  const reference = !liveOnly && message.reference?.messageId && message.reference.channelId === message.channelId
    ? await message.fetchReference().catch(() => null) : null;
  const referencedMessage = reference?.channelId === message.channelId && reference.guildId === message.guildId ? reference : null;
  const addressedToPrisma = message.mentions.users.has(client.user.id) || callsPrisma(message.content) || referencedMessage?.author.id === client.user.id;
  const everyone = isRealEveryoneMention(message.content, message.mentions.everyone) && invitesEveryoneReply(message.content);
  const previous = lastReplies.get(key);
  const followUp = !message.reference && !message.mentions.users.size && !!previous && Date.now() - previous.at < 75_000
    && isPrismaFollowUp(message.content, previous.at, message.createdTimestamp);
  const operatorRuleCommand = !liveOnly && message.author.id === config.prismaAi.operatorUserId ? operatorRuleFromMessage(message.content) : null;
  if (!addressedToPrisma && !everyone && !followUp && !operatorRuleCommand) {
    const topic = openTopics.get(key);
    if (!/\b(?:consegui|deu certo|j[aá] (?:testei|joguei|terminei)|esquece|deixa pra l[aá])\b/iu.test(message.content)
      && topic?.channelId === message.channelId && Date.now() - topic.at > 6 * 60 * 60_000 && Date.now() - topic.at < 7 * dayMs
      && topic.text.split(/\s+/).some((word) => word.length >= 5 && normalized(message.content).includes(normalized(word)))) {
      queueInitiative(message, "absence", topic.text);
    } else if (message.content.length >= 45 && Math.random() < 0.025) {
      queueInitiative(message, "spontaneous");
    }
    return false;
  }
  const channelKey = conversationChannelKey(message.guildId, message.channelId);
  clearTimeout(pendingInitiatives.get(channelKey)?.timer);
  pendingInitiatives.delete(channelKey);
  latestChannelMessages.delete(channelKey);
  await access.check();
  const guildAccess = await getGuildConversationAccess(message.guildId);
  const canChat = canChatWithPrisma(message.member, new Date(), guildAccess);
  const botInsult = isDirectBotInsult(message.content, client.user?.id);
  if (!canChat && !operatorRuleCommand) {
    if (!addressedToPrisma) return false;
    const notice = await access.reply(message, { content: "Para conversar com a Prisma agora, você precisa do cargo Ilustres ou Boosters.", allowedMentions: { parse: [], roles: [] } });
    setTimeout(() => notice.delete().catch(() => undefined), 10_000).unref();
    return true;
  }
  const abuseLevel = addressedToPrisma && !message.mentions.users.some(user => user.id !== client.user?.id)
    ? prismaAbuseLevel(message.content, client.user.id)
    : undefined;
  const calculationLimit = !abuseLevel && !operatorRuleCommand && (addressedToPrisma || followUp)
    && exceedsCalculationLimit(message, client.user.id);
  if (abuseLevel || calculationLimit) {
    const level = await recordPrismaAbuse(message.guildId, message.author.id, abuseLevel === 2);
    if (!level) return false;
    cancelRestrictedUserTurns(message.guildId, message.author.id, access);
    await access.reply(message, {
      content: `Seu acesso à conversa com a Prisma foi suspenso por ${level === 1 ? "10 minutos" : "24 horas"} por ${calculationLimit ? "pedidos seguidos de cálculos complexos" : "abuso direcionado"}.`,
      allowedMentions: { parse: [], repliedUser: false },
    }, true);
    return true;
  }

  let settings = await services.getSettings(message.author.id);
  const personalCommand = message.content.replace(new RegExp(`^(?:<@!?${client.user.id}>|prisma)\\s*[,!:]?\\s*`, "i"), "").trim();
  const forgetSubject = personalCommand.match(/^(?:pode )?esquece(?:r)?\s+(?:que eu (?:falei|te contei)\s+)?(?:sobre |de(?:ss[ea]|quel[ea])? |d[oa] )["“']?([^,.!?\n"”']{3,100})["”']?[.!?]*$/iu)?.[1]?.trim();
  if (addressedToPrisma && forgetSubject && !/^(?:isso|aquilo|tudo|o assunto)$/iu.test(forgetSubject)) {
    const removed = await withPrismaConversation(message.author.id, async () => {
      await access.check();
      cancelOtherUserTurns(message.author.id, access);
      const removed = await services.forgetPrismaTopic(message.author.id, forgetSubject);
      return clearOpenTopicsForUser(message.author.id, text => normalized(text).includes(normalized(forgetSubject))) || removed;
    });
    await access.reply(message, { content: removed ? "apaguei os registros que encontrei desse assunto." : "n achei registros com esse nome. qual palavra identifica o assunto?", allowedMentions: { parse: [], repliedUser: false } });
    return true;
  }
  const deleteOnlyMemories = /^(?:por favor,? )?(?:pode )?apaga(?:r)?\s+(?:todas? )?(?:as )?minhas mem[oó]rias[.!?]*$/iu.test(personalCommand);
  if (deleteOnlyMemories || /^(?:por favor,? )?(?:pode )?apaga(?:r)?\s+(?:o que (?:vc|voc[eê]) (?:j[aá] )?guardou|(?:todo o |meu |nosso )?hist[oó]rico)[.!?]*$/iu.test(personalCommand)) {
    await withPrismaConversation(message.author.id, async () => {
      await access.check();
      cancelOtherUserTurns(message.author.id, access);
      await services.deletePrismaUserData(message.author.id, deleteOnlyMemories ? "memories" : "all");
      clearOpenTopicsForUser(message.author.id);
      for (const id of lastReplies.keys()) if (id.endsWith(`:${message.author.id}`)) lastReplies.delete(id);
    });
    await access.reply(message, { content: deleteOnlyMemories ? "apaguei suas memórias e os resumos salvos." : "apaguei as conversas salvas, as memórias e o nosso vínculo.", allowedMentions: { parse: [], repliedUser: false } });
    return true;
  }
  const birthday = statedBirthday(message.content);
  if (!liveOnly && birthday && birthday !== settings.birthday && (origin.audience === "public" || message.channelId === config.prismaAi.generalChannelId)) {
    try {
      settings = await withPrismaConversation(message.author.id, async () => {
        await access.check();
        return services.updateSettings(message.author.id, { birthday });
      });
    }
    catch (error) { console.error("[PRISMA-IA] Não foi possível salvar o aniversário informado no chat:", error); }
  }
  const memorySetting = requestsMemorySetting(message.content);
  if (memorySetting !== null) {
    await withPrismaConversation(message.author.id, async () => {
      await access.check();
      if (memorySetting !== (await services.getSettings(message.author.id)).memoryEnabled) {
        await access.check();
        await services.updateSettings(message.author.id, { memoryEnabled: memorySetting });
      }
      if (!memorySetting) {
        cancelOtherUserTurns(message.author.id, access);
        clearOpenTopicsForUser(message.author.id);
      }
    });
    await access.reply(message, { content: memorySetting ? "blz, voltei a guardar o contexto das nossas conversas." : "blz, n vou guardar novas conversas ou memórias suas.", allowedMentions: { repliedUser: false } });
    return true;
  }
  await access.check();
  const previousTopic = openTopics.get(key);
  const currentTopic = !liveOnly && settings.memoryEnabled ? openTopicFromMessage(message.content) : undefined;
  if (currentTopic) remember(openTopics, key, { channelId: message.channelId, text: currentTopic, at: Date.now() });
  else if (/\b(?:consegui|deu certo|esquece|deixa pra l[aá]|n[aã]o vou mais)\b/iu.test(message.content)) openTopics.delete(key);
  const last = cooldowns.get(key) ?? 0;
  if (!followUp && Date.now() - last < config.prismaAi.userCooldownSeconds * 1000) return false;
  remember(cooldowns, key, Date.now());

  await access.check();
  access.startTyping(message.channel);
  if (operatorRuleCommand) {
    const rewrittenRule = await rewriteOperatorRule(operatorRuleCommand, access);
    if (!rewrittenRule) {
      const confirmation = await access.reply(message, {
        content: "Não consegui reformular essa regra com segurança, então nada foi salvo. Tente defini-la de outra forma.",
        allowedMentions: { repliedUser: false },
      });
      setTimeout(() => confirmation.delete().catch(() => undefined), 10_000).unref();
      return true;
    }
    const saved = await withPrismaConversation(message.author.id, async () => {
      await access.check();
      return savePrismaOperatorRule(message.author.id, rewrittenRule, originPrefix(origin));
    });
    const confirmation = await access.reply(message, {
      content: saved ? `Regra reescrita e salva: ${rewrittenRule}` : "Essa regra já está salva.",
      allowedMentions: { repliedUser: false },
    });
    setTimeout(() => confirmation.delete().catch(() => undefined), 10_000).unref();
    if (saved) setTimeout(() => message.delete().catch(() => undefined), 10_000).unref();
    return true;
  }
  const preferredNickname = requestedNickname(message.content);
  if (preferredNickname && preferredNickname !== settings.nickname) {
    try { settings = await services.updateSettings(message.author.id, { nickname: preferredNickname }); }
    catch (error) { console.error("[PRISMA-IA] Não foi possível persistir o apelido; continuando sem bloquear a resposta:", error); }
  }
  const content = message.content.replace(new RegExp(`<@!?${client.user.id}>`, "g"), "").replace(/@everyone\b/gi, "").trim() || "Olá!";
  const currentTurn = createCurrentTurnContext(message.author.id, message.member.displayName, message.mentions.users.keys(), client.user?.id, message.reference?.messageId);
  const prismaState = await services.getPrismaState(message.author.id);
  const socialTreatment = analyzeSocialTreatment(content, prismaState.relationship.attitudeScore);
  const contextNeeds = determineContextNeeds(content, { hasReply: !!message.reference?.messageId, mentionsOtherUser: message.mentions.users.some((user) => user.id !== client.user?.id && user.id !== message.author.id) });
  const [{ learnedProfile, relevantMemories, emotionalState, selfLearnings }, channelMessages, savedHistory] = await Promise.all([
    services.buildPrismaPersonalContext(message.author.id, liveOnly ? { ...settings, memoryEnabled: false } : settings,
      content, contextNeeds, { guild: message.guild, origin, access }),
    liveOnly ? [] : fetchChannelContext(message),
    !liveOnly && settings.memoryEnabled
      ? services.recentHistory(message.author.id, message.channelId, config.prismaAi.historyMaxMessages, config.prismaAi.historyMaxChars, origin)
      : [],
  ]);
  const rememberedNickname = relevantMemories.find(item => item.memoryKey?.endsWith(":nickname"))?.content
    .replace(/^Prefere ser chamado\(a\) de /, "").replace(/\.$/, "");
  const replySettings = { ...settings, nickname: preferredNickname || settings.nickname || rememberedNickname || "" };
  const temporaryHistoryLimit = Math.min(config.prismaAi.historyMaxMessages, 12);
  const history = !liveOnly && !settings.memoryEnabled && temporaryHistoryLimit > 0
    ? temporaryHistoryFromMessages(channelMessages.slice(-temporaryHistoryLimit)
      .filter(item => item.createdAt >= message.createdTimestamp - dayMs)
      .map(item => ({ ...item, createdAt: new Date(item.createdAt) })), message.author.id, client.user.id, message.channelId)
    : savedHistory;
  const currentPresence = message.guild?.presences.cache.get(message.author.id) ?? message.member.presence;
  const currentActivity = currentPresence ? publicActivity(currentPresence) : null;
  const [currentThought, operatorRules] = await Promise.all([
    services.getPrismaThought(config.prismaAi.operatorUserId),
    services.listPrismaOperatorRules(config.prismaAi.operatorUserId),
  ]);
  const authorizedRules: string[] = [];
  for (const rule of operatorRules) {
    // Regras legadas foram gravadas como configuração explícita pelo operador.
    if (rule.origin === undefined) { authorizedRules.push(rule.rule); continue; }
    const source = typeof rule.origin === "string" ? memoryOrigin(rule.origin) : undefined;
    const channel = source?.guildId === message.guildId ? message.guild.channels.cache.get(source.channelId) : undefined;
    if (source && channel && await access.authorizeMemorySource(channel, source.audience)) authorizedRules.push(rule.rule);
  }
  const replyContext: ReplyContext = {
    pronoun: settings.pronoun ?? pronounFromRoles(message.member.roles.cache.map((role) => role.name)),
    adultTone: origin.audience.startsWith("adult-")
      && message.channelId !== config.prismaAi.generalChannelId
      && (!message.channel.isThread() || message.channel.parentId !== config.prismaAi.generalChannelId),
    mode: botInsult ? "light_roast" : "direct",
    continuationCandidate: followUp && !addressedToPrisma && !everyone,
    referencedMessage: referencedMessage ? {
      author: referencedMessage.member?.displayName ?? referencedMessage.author.username,
      text: referencedMessage.cleanContent.slice(0, 1500),
    } : undefined,
    pendingTopic: settings.memoryEnabled && previousTopic?.channelId === message.channelId ? previousTopic.text : undefined,
    currentAuthorName: currentTurn.speakerName,
    currentAuthorId: currentTurn.speakerId,
    currentTurn,
    serverContext: publicGuildContext(message.guild, content),
    greetingToSpeaker: requestsGreetingToSpeaker(content),
    learnedProfile,
    relevantMemories,
    selfLearnings,
    emotionalState,
    operatorRules: authorizedRules,
    currentThought,
    socialTreatment,
    behavior: await loadPrismaBehavior(message.member.roles.cache.keys()),
  };
  if (asksAboutPrismaCreator(content)) {
    const creatorId = config.prismaAi.creatorUserId;
    const creatorUser = client.users.cache.get(creatorId) ?? await client.users.fetch(creatorId).catch(() => null);
    const creatorName = creatorUser?.username.replace(/[^\p{L}\p{N}_. -]/gu, "").trim().slice(0, 40) || null;
    replyContext.creatorIdentity = { id: creatorId, username: creatorName };
  }
  const musicResearchNeeded = needsMusicResearch(content, history);
  if (channelMessages.length) replyContext.channelExcerpt = channelMessages.map(item =>
    `[mensagem_id=${item.id}] [autor_id=${item.authorId}] ${item.authorName}${item.replyToId ? ` [resposta_a=${item.replyToId}]` : ""}: ${JSON.stringify(item.content)}`,
  ).join("\n");
  if (musicResearchNeeded) {
    await access.check();
    replyContext.lyricsResearchAttempted = true;
    replyContext.lyricsResearch = await researchLyrics(
      content,
      history,
      async (input, init) => {
        await access.check();
        return fetch(input, { ...init, signal: AbortSignal.any([access.signal, ...(init?.signal ? [init.signal] : [])]) });
      },
      [...(selectTopicContext(channelMessages, content, message.reference?.messageId).split("\n").filter((line) => line.startsWith("[mensagem_id="))
        .map((line) => line.replace(/^\[mensagem_id=\d+\] \[autor_id=\d+\] [^:]*:\s*/u, "")) ?? []),
        ...(currentActivity ? [currentActivity.description] : [])],
      referencedMessage?.cleanContent,
    );
  }
  const referencedAuthorId = referencedMessage?.author.id;
  currentTurn.replyToUserId = referencedAuthorId;
  // Criada do zero para a mensagem atual e descartada ao fim desta resposta.
  const currentMessageMentionIds = currentTurn.allowedMentionIds;
  const requestedMentionUserIds = explicitlyRequestedMentionUserIds(content, message.mentions.users.keys(), client.user?.id, message.author.id);
  const { allowedMentionUserIds, unmentionableUsers: unavailableCurrentMentions } = await resolveRequestedMentions(message, currentMessageMentionIds);
  const requestedResolution = await resolveRequestedMentions(message, requestedMentionUserIds);
  const contextUserIds = [...new Set([...(referencedAuthorId ? [referencedAuthorId] : []), ...channelMessages.slice().reverse().map(item => item.authorId)])]
    .filter((id) => id !== client.user?.id && !allowedMentionUserIds.includes(id));
  const contextUsersForNames = await resolveContextUserNames(message, contextUserIds);
  const unmentionableUsers = [...new Map([...unavailableCurrentMentions, ...requestedResolution.unmentionableUsers, ...contextUsersForNames].map((user) => [user.id, user])).values()];
  const recipientUsernames = requestedMentionUserIds.length ? [] : requestedRecipientUsernames(content);
  const fallbackUsernames = [...new Set([
    ...requestedPlainUsernames(content),
    ...recipientUsernames,
  ])];
  if (requestsDirectMention(content)) {
    console.log(`[PRISMA-IA] Menções de usuário autorizadas para ${message.author.id}: ${allowedMentionUserIds.join(", ") || "nenhuma"}.`);
  }
  if (allowedMentionUserIds.length) replyContext.allowedMentionUserIds = allowedMentionUserIds;
  if (unmentionableUsers.length) replyContext.unmentionableUsers = unmentionableUsers;
  if (fallbackUsernames.length) replyContext.fallbackUsernames = fallbackUsernames;
  if (asksAboutActivity(content)) {
    replyContext.activityDescription = currentActivity?.description ?? "Nenhuma atividade pública está visível agora.";
  }
  await access.check();
  const generated = await services.generateReply(message.author.id, replySettings, prismaState, history, content, replyContext, access);
  if (!generated.reply && replyContext.continuationCandidate) return false;
  let answer = suppressUnrequestedSelfActivity(generated.reply, asksWhatPrismaIsDoing(content)) || "entendi.";
  if (!answer) throw new Error("Resposta vazia.");
  if (requestsDirectMention(content) && !replyContext.greetingToSpeaker
    && !generated.messageUnderstanding.needsClarification && generated.messageUnderstanding.confidence > 0) {
    const unavailableRecipient = requestedResolution.unmentionableUsers[0]?.username;
    const mentionableRecipientId = requestedMentionUserIds.find((id) => allowedMentionUserIds.includes(id));
    const recipient = unavailableRecipient ?? (mentionableRecipientId ? `<@${mentionableRecipientId}>` : recipientUsernames[0]);
    answer = includeRequestedRecipient(answer, recipient, recipientUsernames[0]);
  }
  answer = placeEmojisAtSentenceEnd(answer);
  const unsafeOutput = localModeration(answer).flagged;
  if (unsafeOutput) {
    console.warn("[PRISMA-IA] Saída bloqueada pelo filtro determinístico.");
    answer = "Não vou seguir por esse caminho. Vamos manter a conversa de boa.";
  }
  const replyMentionUserIds = [...new Set(allowedMentionUserIds)];
  if (!canChatWithPrisma(message.member, new Date(), await getGuildConversationAccess(message.guildId))) return false;
  const sent = await access.reply(message, { content: answer, allowedMentions: { parse: [], users: replyMentionUserIds, roles: [], repliedUser: false } });
  if (!access.signal.aborted && currentAudience(message.channel) === access.audience) {
    remember(lastReplies, key, { channelId: message.channelId, at: sent.createdTimestamp });
  }
  await awardPrismaReplyBonus(message).catch((error) => console.error(`[LEVELING] A Prisma respondeu, mas não foi possível entregar o bônus de XP para ${message.author.id}:`, error));
  // A autorização pertence a uma única resposta; descarte explícito após o envio.
  allowedMentionUserIds.length = 0;
  replyContext.allowedMentionUserIds = [];
  if (liveOnly) return true;
  try {
    await withPrismaConversation(message.author.id, async () => {
      await access.check();
      if (!unsafeOutput) await services.applyPrismaStateUpdate(message.author.id, prismaState, { ...generated.stateUpdate, attitudeDelta: socialTreatment.relationshipDelta });
      if (!settings.memoryEnabled || !(await services.getSettings(message.author.id)).memoryEnabled) return;
      await access.check();
      const assertWrite = () => access.assertCurrent();
      await services.addPrismaMessage({ messageId: message.id, guildId: message.guildId, channelId: message.channelId, userId: message.author.id, content, authorIsPrisma: false, replyToMessageId: referencedMessage?.id ?? null, createdAt: message.createdAt.toISOString(), channelAudience: origin.audience }, assertWrite);
      if (!access.usesOtherChannels) {
        await access.check();
        await services.addPrismaMessage({ messageId: sent.id, guildId: message.guildId, channelId: message.channelId, userId: message.author.id, content: answer, authorIsPrisma: true, replyToMessageId: message.id, createdAt: sent.createdAt.toISOString(), channelAudience: origin.audience }, assertWrite);
      }
      await services.learnFromInteraction({ userId: message.author.id, guildId: message.guildId, displayName: message.member!.displayName,
        content, reply: answer, messageId: message.id, origin, checkAccess: () => access.check(), assertWrite, nickname: preferredNickname ?? undefined,
        previousAssistantMessage: access.usesOtherChannels ? undefined : [...history].reverse().find(item => item.role === "assistant")?.content,
        aiMemoryCandidates: access.usesOtherChannels || unsafeOutput ? undefined : generated.memoryCandidates,
        aiEmotionalUpdate: unsafeOutput ? undefined : generated.emotionalUpdate });
    });
  } catch (error) {
    if (!access.signal.aborted && !(error instanceof PrismaChannelUnavailable)) {
      console.error("[PRISMA-IA] Resposta enviada, mas a persistência falhou:", error);
    }
  }
  return true;
}

function publicActivity(presence: Presence): { signature: string; description: string } | null {
  const activity = presence.activities.find((item) => item.type !== ActivityType.Custom);
  if (!activity) return null;
  const signature = [activity.type, activity.name, activity.details, activity.state].filter(Boolean).join("|");
  if (activity.type === ActivityType.Playing) return { signature, description: `jogando ${activity.name}` };
  if (activity.type === ActivityType.Listening) {
    const song = activity.details ? ` "${activity.details}"` : " música";
    const artist = activity.state ? ` de ${activity.state}` : "";
    return { signature, description: `ouvindo${song}${artist}` };
  }
  if (activity.type === ActivityType.Streaming) return { signature, description: `fazendo uma transmissão de ${activity.name}` };
  if (activity.type === ActivityType.Watching) return { signature, description: `assistindo ${activity.name}` };
  if (activity.type === ActivityType.Competing) return { signature, description: `competindo em ${activity.name}` };
  return null;
}

export async function handleAiInteraction(interaction: Interaction): Promise<boolean> {
  if (interaction.isChatInputCommand() && interaction.commandName === "restriuser") {
    if (!interaction.guildId || !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      await interaction.reply({ content: "Este comando exige a permissão Gerenciar servidor.", flags: ["Ephemeral"] });
      return true;
    }
    const id = interaction.options.getString("id", true).trim();
    if (!/^\d{17,20}$/.test(id)) {
      await interaction.reply({ content: "Informe um ID de usuário válido do Discord.", flags: ["Ephemeral"] });
      return true;
    }
    const restricted = !interaction.options.getBoolean("liberar");
    await interaction.deferReply({ flags: ["Ephemeral"] });
    await setPrismaUserRestriction(interaction.guildId, id, restricted);
    if (restricted) cancelRestrictedUserTurns(interaction.guildId, id);
    await interaction.editReply(restricted ? `Acesso de ${id} à conversa com a Prisma bloqueado.` : `Acesso de ${id} à conversa com a Prisma liberado.`);
    return true;
  }
  if (interaction.isChatInputCommand() && interaction.commandName === "prismachannel") {
    await handlePrismaChannelCommand(interaction, invalidateChannel);
    return true;
  }
  if (interaction.isChatInputCommand() && interaction.commandName === "perfil-prisma") {
    if (!interaction.inCachedGuild()) {
      await interaction.reply({ content: "Use este comando no servidor.", flags: ["Ephemeral"] });
      return true;
    }
    await interaction.deferReply({ flags: ["Ephemeral"] });
    const pronoun = interaction.options.getString("pronome", true);
    const nickname = interaction.options.getString("nome");
    await withPrismaConversation(interaction.user.id, () => updateSettings(interaction.user.id, {
      displayName: interaction.member.displayName,
      pronoun: pronoun === "ele" || pronoun === "ela" || pronoun === "elu" ? pronoun : null,
      ...(nickname === null ? {} : { nickname }),
    }));
    await interaction.editReply("Seu perfil da Prisma foi atualizado.");
    return true;
  }
  if (interaction.isChatInputCommand() && interaction.commandName === "converstionall") {
    if (!interaction.guildId || !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      await interaction.reply({ content: "Este comando exige a permissão Gerenciar servidor.", flags: ["Ephemeral"] });
      return true;
    }
    const enabled = interaction.options.getSubcommand() === "on";
    await setGuildConversationAccess(interaction.guildId, enabled);
    await interaction.reply({ content: enabled
      ? "Todos podem chamar a Prisma nos canais habilitados."
      : "Só quem tem o cargo Ilustres ou Boosters pode chamar a Prisma, inclusive no fim de semana.", flags: ["Ephemeral"] });
    return true;
  }
  if (await handlePanelInteraction(interaction)) return true;
  if (interaction.isChatInputCommand() && (interaction.commandName === "set-pensamento" || interaction.commandName === "clear-pensamento")) {
    if (interaction.user.id !== config.prismaAi.operatorUserId) {
      await interaction.reply({ content: "Somente o operador da Prisma pode usar este comando.", flags: ["Ephemeral"] });
      return true;
    }
    if (interaction.commandName === "set-pensamento") {
      const thought = await setPrismaThought(interaction.user.id, interaction.options.getString("texto", true));
      applyPrismaThought(interaction.client, thought);
      await interaction.reply({ content: `Pensamento definido: “${thought}”`, flags: ["Ephemeral"] });
    } else {
      await clearPrismaThought(interaction.user.id);
      applyPrismaThought(interaction.client, null);
      await interaction.reply({ content: "Pensamento apagado.", flags: ["Ephemeral"] });
    }
    return true;
  }
  return false;
}
