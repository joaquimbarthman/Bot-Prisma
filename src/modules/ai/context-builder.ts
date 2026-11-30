import type { Guild, GuildBasedChannel } from "discord.js";
import { getEmotionalState, getRelevantPrismaMemories, listActiveSelfLearnings, profileFacetsFromMemories, PRISMA_MEMORY_LIMIT, type PrismaMemory, type PrismaProfile, type UserSettings } from "./store.js";
import { learningOriginPrefix, memoryOrigin, originPrefix, type ContextOrigin } from "./context-origin.js";
import type { ConversationAccess } from "./conversation-access.js";

export type PrismaPersonalContext = {
  learnedProfile: PrismaProfile | null;
  relevantMemories: Awaited<ReturnType<typeof getRelevantPrismaMemories>>;
  emotionalState: Awaited<ReturnType<typeof getEmotionalState>> | undefined;
  selfLearnings: Awaited<ReturnType<typeof listActiveSelfLearnings>>;
};

export type ContextNeeds = {
  recentHistory: true;
  memories: boolean;
  channelContext: boolean;
  expandedChannelContext: boolean;
  userProfile: boolean;
};

const oldContextPattern = /\b(?:lembra|lembrar|ontem|outro dia|antes|última vez|ultima vez|semana passada|eu te falei|eu tinha (?:dito|falado)|aquele projeto|aquela pessoa|meu favorito|oq eu tinha falado)\b/iu;
const memoryPattern = /\b(?:lembra|meu|minha|favorit[oa]|eu gosto|eu curto|eu prefiro|eu te falei|eu tinha (?:dito|falado)|aquele projeto|aquela pessoa)\b/iu;
const channelPattern = /\b(?:oq|o que|que)\s+(?:ele|ela|eles|elas|vcs|vocês?)\s+(?:falou|disse|falaram|disseram|acham)|\b(?:essa|aquela)\s+(?:conversa|discussão)|\boq aconteceu aqui\b|\bisso q(?:ue)? (?:ele|ela) (?:disse|falou)\b|\bvc viu(?: oq)?\b/iu;
const recommendationPattern = /\b(?:recomend[ae]|indic[ae]|sugere|sugest[aã]o|me ajuda a escolher|qual (?:jogo|filme|s[eé]rie|m[uú]sica))\b/iu;

export function determineContextNeeds(content: string, options: { hasReply?: boolean; mentionsOtherUser?: boolean } = {}): ContextNeeds {
  const oldContext = oldContextPattern.test(content);
  const personalContext = oldContext || memoryPattern.test(content) || recommendationPattern.test(content);
  return {
    recentHistory: true,
    memories: personalContext,
    channelContext: !!options.hasReply || !!options.mentionsOtherUser || channelPattern.test(content),
    expandedChannelContext: oldContext && (!!options.hasReply || channelPattern.test(content)),
    userProfile: personalContext,
  };
}

export function publicGuildContext(guild: Pick<Guild, "name" | "description" | "features">, content: string) {
  if (!/\b(?:servidor|comunidade)\b/iu.test(content)) return undefined;
  return {
    name: guild.name.slice(0, 100),
    discoveryDescription: guild.features.includes("DISCOVERABLE") ? guild.description?.slice(0, 300) : undefined,
  };
}

function uniqueSelfLearnings<T extends { insight: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = item.insight.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (!key || seen.has(key)) return false;
    seen.add(key); return true;
  }).slice(0, 6);
}

type PersonalContextScope = { guild: Guild; origin: ContextOrigin; access: Pick<ConversationAccess, "authorizeMemorySource"> };

export async function selectAuthorizedMemories(memories: PrismaMemory[], needs: ContextNeeds, scope: PersonalContextScope): Promise<PrismaMemory[]> {
  const relevantMemories: PrismaMemory[] = [];
  const validated = new Map<string, boolean>();
  for (const memory of memories) {
    if (relevantMemories.length >= 5) break;
    const origin = memoryOrigin(memory.memoryKey);
    if (!origin || origin.guildId !== scope.guild.id || (origin.localOnly && origin.channelId !== scope.origin.channelId)
      || (!needs.memories && !needs.userProfile && !memory.memoryKey?.endsWith(":nickname"))) continue;
    const key = originPrefix(origin);
    let allowed = validated.get(key);
    if (allowed === undefined) {
      const channel: GuildBasedChannel | undefined = scope.guild.channels.cache.get(origin.channelId);
      allowed = !!channel && await scope.access.authorizeMemorySource(channel, origin.audience);
      validated.set(key, allowed);
    }
    if (allowed) relevantMemories.push(memory);
  }
  return relevantMemories;
}

/** Carrega somente o contexto privado necessário para a mensagem atual. */
export async function buildPrismaPersonalContext(userId: string, settings: UserSettings, currentMessage: string, needs: ContextNeeds,
  scope: PersonalContextScope,
): Promise<PrismaPersonalContext> {
  const [memories, emotionalState, selfLearnings] = await Promise.all([
    settings.memoryEnabled && (needs.memories || needs.userProfile || !settings.nickname)
      ? getRelevantPrismaMemories(userId, PRISMA_MEMORY_LIMIT, currentMessage) : [],
    getEmotionalState(userId),
    listActiveSelfLearnings(userId, 8, learningOriginPrefix(scope.origin)),
  ]);
  const relevantMemories = await selectAuthorizedMemories(memories, needs, scope);
  const learnedProfile = needs.userProfile && relevantMemories.length ? {
    userId, displayName: null, profileSummary: null,
    communicationStyle: relevantMemories.find(item => item.memoryKey?.endsWith(":communication-style"))?.content
      .replace(/^Prefere respostas\s+/i, "").replace(/\.$/, "") ?? null,
    ...profileFacetsFromMemories(relevantMemories),
  } : null;
  return { learnedProfile, relevantMemories, emotionalState, selfLearnings: uniqueSelfLearnings(selfLearnings) };
}
