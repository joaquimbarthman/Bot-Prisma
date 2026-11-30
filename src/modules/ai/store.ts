import { createClient } from "@supabase/supabase-js";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "../../config.js";
import { sanitizeNickname } from "./personality.js";
import {
  applyValidatedStateUpdate,
  decayTemperament,
  defaultRelationship,
  defaultTemperament,
  prismaMoods,
  safeAboutMe,
  safeRecentMilestones,
  safeRelationshipSummary,
  type PrismaMood,
  type PrismaRelationship,
  type PrismaStateUpdate,
  type PrismaTemperament,
  type PrismaUserState,
} from "./state.js";
import { applyEmotionalUpdate, clampEmotion, decayEmotionalState, defaultEmotionalState, type PrismaEmotionalState, type PrismaEmotionalUpdate } from "./emotional-state.js";
import { localModeration, normalizeText } from "../moderation/filter.js";
import { decideMemoryPersistence, planMemoryCleanup } from "./memory-policy.js";

export type { PrismaMood, PrismaRelationship, PrismaStateUpdate, PrismaTemperament, PrismaUserState } from "./state.js";

export type UserSettings = { nickname: string; displayName?: string; pronoun?: "ele" | "ela" | "elu" | null; aboutMe: string; birthday: string; allowMentions: boolean; memoryEnabled: boolean; spontaneousInteractions: boolean; activityComments?: boolean; topicFollowUps?: boolean; publicBirthday?: boolean };
export type HistoryItem = { discordId: string; channelId: string; role: "user" | "assistant"; content: string; createdAt: string };
export type PrismaProfile = { userId: string; displayName: string | null; profileSummary: string | null; communicationStyle: string | null; interests: string[]; knownPreferences: string[] };
export type PrismaMemory = { id?: number; userId: string; memoryType: string; content: string; importance: number; confidence: number; sourceSummaryDate?: string; sourceMessageId?: string | null; memoryKey?: string; occurrenceCount?: number; lastSeenAt?: string; status?: "active" | "superseded" | "forgotten"; supersededBy?: number | null; validUntil?: string | null; lastConfirmedAt?: string };
export type PrismaMessage = { messageId: string; guildId: string; channelId: string; userId: string; content: string; authorIsPrisma: boolean; replyToMessageId?: string | null; createdAt: string; channelAudience?: import("./channel-policy.js").ChannelAudience };
export type PrismaDailySummary = { userId: string; summaryDate: string; summary: string; updatedAt?: string };
export type PrismaPeriodSummary = { userId: string; periodType: "weekly" | "monthly"; periodStart: string; periodEnd: string; summary: string; updatedAt?: string };
export type PrismaDailyBatch = { userId: string; summaryDate: string; messages: PrismaMessage[] };
export type PrismaDailySummaryJob = { userId: string; summaryDate: string; status: "pending" | "processing" | "completed" | "failed"; startedAt?: string; completedAt?: string; messageCount: number; error?: string };
export type UsageItem = { discordId: string; model: string; inputTokens: number; outputTokens: number; totalTokens: number; estimatedCostUsd: number; estimatedCostBrl: number; createdAt: string };
export type PrismaOperatorRule = { id?: number; ownerId: string; rule: string; createdAt: string; origin?: string };
export type PrismaSelfLearning = { id?: number; learningKey: string; category: string; insight: string; confidence: number; evidenceCount: number; status: "candidate" | "active" | "inactive" | "archived" | "rejected"; uniqueUsers?: number; differentDays?: number; lastObservedAt?: string; updatedAt?: string; evidenceKeys?: string[] };
type SpontaneousEvent = { discordId: string; createdAt: string; interactionType?: "spontaneous" | "absence" | "birthday" };
type Database = {
  settings: Record<string, UserSettings>;
  relationships: Record<string, PrismaRelationship>;
  temperaments: Record<string, PrismaTemperament>;
  history: HistoryItem[];
  usage: UsageItem[];
  spontaneous: SpontaneousEvent[];
  profiles?: Record<string, PrismaProfile>;
  memories?: PrismaMemory[];
  emotionalStates?: Record<string, PrismaEmotionalState>;
  prismaMessages?: PrismaMessage[];
  dailySummaries?: PrismaDailySummary[];
  periodSummaries?: PrismaPeriodSummary[];
  operatorRules?: PrismaOperatorRule[];
  selfLearnings?: PrismaSelfLearning[];
  dailySummaryJobs?: PrismaDailySummaryJob[];
};

const defaults: UserSettings = { nickname: "", aboutMe: "", birthday: "", allowMentions: true, memoryEnabled: true, spontaneousInteractions: true, activityComments: true, topicFollowUps: true, publicBirthday: true };
const privacySafeDefaults: UserSettings = { nickname: "", aboutMe: "", birthday: "", allowMentions: false, memoryEnabled: false, spontaneousInteractions: false };
const file = path.resolve(config.dataDir, "ai-module.json");
const supabase = config.supabaseUrl && config.supabaseSecretKey
  ? createClient(config.supabaseUrl, config.supabaseSecretKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } })
  : null;
let localQueue = Promise.resolve();
let warnedMissingStateRpc = false;
const stateQueues = new Map<string, Promise<void>>();
const stateRevisions = new Map<string, number>();
const historyQueues = new Map<string, Promise<void>>();
const historyRevisions = new Map<string, number>();
const prismaThoughtPrefix = "PRISMA-THOUGHT:";
const operatorRulesCache = new Map<string, { expiresAt: number; loadedAt: number; rules: PrismaOperatorRule[] }>();
const operatorRulesLastErrors = new Map<string, { at: number; message: string }>();
export const PRISMA_OPERATOR_RULES_CACHE_TTL_MS = 45_000;

function remoteFailure(operation: string, error: unknown): void {
  console.error(`[SUPABASE] ${operation} falhou; operação mantida em modo seguro:`, error);
}

function booleanOrDefault(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function normalizeSettings(value: Partial<UserSettings>): UserSettings {
  return {
    nickname: sanitizeNickname(value.nickname),
    displayName: sanitizeNickname(value.displayName) || undefined,
    pronoun: value.pronoun === "ele" || value.pronoun === "ela" || value.pronoun === "elu" ? value.pronoun : null,
    aboutMe: safeAboutMe(value.aboutMe) ?? "",
    birthday: typeof value.birthday === "string" && /^(0[1-9]|[12][0-9]|3[01])\/(0[1-9]|1[0-2])$/.test(value.birthday) ? value.birthday : "",
    allowMentions: booleanOrDefault(value.allowMentions, defaults.allowMentions),
    memoryEnabled: booleanOrDefault(value.memoryEnabled, defaults.memoryEnabled),
    spontaneousInteractions: booleanOrDefault(value.spontaneousInteractions, defaults.spontaneousInteractions),
    activityComments: value.activityComments ?? defaults.activityComments,
    topicFollowUps: value.topicFollowUps ?? defaults.topicFollowUps,
    publicBirthday: value.publicBirthday ?? defaults.publicBirthday,
  };
}

function fromSettings(row: Record<string, unknown> | null): UserSettings {
  if (!row) return { ...defaults };
  return normalizeSettings({
    nickname: row.nickname as string,
    displayName: row.display_name as string,
    pronoun: row.pronoun as UserSettings["pronoun"],
    aboutMe: row.about_me as string,
    birthday: row.birthday as string,
    allowMentions: row.allow_mentions as boolean,
    memoryEnabled: row.memory_enabled as boolean,
    spontaneousInteractions: row.spontaneous_interactions as boolean,
    activityComments: row.activity_comments as UserSettings["activityComments"],
    topicFollowUps: row.topic_follow_ups as UserSettings["topicFollowUps"],
    publicBirthday: row.public_birthday as UserSettings["publicBirthday"],
  });
}

function toSettings(id: string, value: UserSettings) {
  return {
    discord_id: id,
    nickname: value.nickname,
    about_me: value.aboutMe,
    birthday: value.birthday || null,
    allow_mentions: value.allowMentions,
    memory_enabled: value.memoryEnabled,
    spontaneous_interactions: value.spontaneousInteractions,
    updated_at: new Date().toISOString(),
  };
}

function historyFromPrismaMessage(row: Record<string, unknown>): HistoryItem {
  return {
    discordId: row.user_id as string,
    channelId: row.channel_id as string,
    role: row.author_is_prisma ? "assistant" : "user",
    content: row.content as string,
    createdAt: row.created_at as string,
  };
}

function score(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.min(100, Math.round(number))) : fallback;
}

function timestamp(value: unknown, fallback: string): string {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : fallback;
}

function fromRelationship(id: string, row: Record<string, unknown> | null, now: string): PrismaRelationship {
  const fallback = defaultRelationship(id, now);
  if (!row) return fallback;
  return {
    discordId: id,
    attitudeScore: Math.max(-5, Math.min(10, Math.round(Number(row.attitude_score ?? row.attitudeScore) || 0))),
    familiarity: score(row.familiarity, fallback.familiarity),
    warmth: score(row.warmth, fallback.warmth),
    patience: score(row.patience, fallback.patience),
    banter: score(row.banter, fallback.banter),
    trust: score(row.trust, fallback.trust),
    relationshipSummary: safeRelationshipSummary(row.relationship_summary ?? row.relationshipSummary) ?? null,
    recentMilestones: safeRecentMilestones(row.recent_milestones ?? row.recentMilestones) ?? [],
    summaryUpdatedAt: typeof (row.summary_updated_at ?? row.summaryUpdatedAt) === "string" ? String(row.summary_updated_at ?? row.summaryUpdatedAt) : null,
    interactionCount: Math.max(0, Math.round(Number(row.interaction_count ?? row.interactionCount) || 0)),
    createdAt: timestamp(row.created_at ?? row.createdAt, now),
    updatedAt: timestamp(row.updated_at ?? row.updatedAt, now),
  };
}

function fromTemperament(id: string, row: Record<string, unknown> | null, now: string): PrismaTemperament {
  const fallback = defaultTemperament(id, now);
  if (!row) return fallback;
  const mood = typeof row.mood === "string" && (prismaMoods as readonly string[]).includes(row.mood) ? row.mood as PrismaMood : "neutral";
  return {
    discordId: id,
    mood,
    energy: score(row.energy, fallback.energy),
    sarcasm: score(row.sarcasm, fallback.sarcasm),
    affection: score(row.affection, fallback.affection),
    lastInteractionAt: typeof (row.last_interaction_at ?? row.lastInteractionAt) === "string" ? String(row.last_interaction_at ?? row.lastInteractionAt) : null,
    updatedAt: timestamp(row.updated_at ?? row.updatedAt, now),
  };
}

function stateRpcParameters(state: PrismaUserState) {
  return {
    p_discord_id: state.relationship.discordId,
    p_familiarity: state.relationship.familiarity,
    p_warmth: state.relationship.warmth,
    p_patience: state.relationship.patience,
    p_banter: state.relationship.banter,
    p_trust: state.relationship.trust,
    p_relationship_summary: state.relationship.relationshipSummary ?? null,
    p_recent_milestones: state.relationship.recentMilestones ?? [],
    p_interaction_count: state.relationship.interactionCount,
    p_summary_updated_at: state.relationship.summaryUpdatedAt ?? null,
    p_relationship_created_at: state.relationship.createdAt,
    p_relationship_updated_at: state.relationship.updatedAt,
    p_mood: state.temperament.mood,
    p_energy: state.temperament.energy,
    p_sarcasm: state.temperament.sarcasm,
    p_affection: state.temperament.affection,
    p_last_interaction_at: state.temperament.lastInteractionAt ?? null,
    p_temperament_updated_at: state.temperament.updatedAt,
  };
}

async function withKeyedLock<T>(locks: Map<string, Promise<void>>, id: string, operation: () => Promise<T>): Promise<T> {
  const previous = locks.get(id) ?? Promise.resolve();
  const result = previous.catch(() => undefined).then(operation);
  const tail = result.then(() => undefined, () => undefined);
  locks.set(id, tail);
  try { return await result; }
  finally { if (locks.get(id) === tail) locks.delete(id); }
}

async function withLocal<T>(operation: (db: Database) => Promise<T> | T, save = false): Promise<T> {
  const task = localQueue.catch(() => undefined).then(async () => {
    const db = await readLocal();
    const result = await operation(db);
    if (save) await saveLocal(db);
    return result;
  });
  localQueue = task.then(() => undefined, () => undefined);
  return task;
}

async function readLocal(): Promise<Database> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<Database>;
    const legacyWeekly = (parsed as Partial<Database> & { weeklySummaries?: Array<{ userId: string; weekStart: string; weekEnd: string; summary: string; updatedAt?: string }> }).weeklySummaries ?? [];
    return {
      settings: parsed.settings ?? {},
      relationships: parsed.relationships ?? {},
      temperaments: parsed.temperaments ?? {},
      history: parsed.history ?? [],
      usage: parsed.usage ?? [],
      spontaneous: parsed.spontaneous ?? [],
      profiles: parsed.profiles ?? {}, memories: parsed.memories ?? [],
      emotionalStates: parsed.emotionalStates ?? {}, prismaMessages: parsed.prismaMessages ?? [], dailySummaries: parsed.dailySummaries ?? [], periodSummaries: parsed.periodSummaries ?? legacyWeekly.map((item) => ({ userId: item.userId, periodType: "weekly", periodStart: item.weekStart, periodEnd: item.weekEnd, summary: item.summary, updatedAt: item.updatedAt })),
      selfLearnings: parsed.selfLearnings ?? [],
      dailySummaryJobs: parsed.dailySummaryJobs ?? [],
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { settings: {}, relationships: {}, temperaments: {}, history: [], usage: [], spontaneous: [], profiles: {}, memories: [], emotionalStates: {}, prismaMessages: [], dailySummaries: [], periodSummaries: [], selfLearnings: [], dailySummaryJobs: [] };
    }
    throw error;
  }
}

export async function getPrismaProfile(userId: string): Promise<PrismaProfile | null> {
  if (supabase) {
    const [profileResult, memoriesResult] = await Promise.all([
      supabase.from("prisma_user_profiles").select("display_name,profile_summary,communication_style").eq("user_id", userId).maybeSingle(),
      supabase.from("prisma_memories").select("memory_type,content").eq("user_id", userId).eq("status", "active").or(`valid_until.is.null,valid_until.gt.${new Date().toISOString()}`).in("memory_type", ["preference", "interest", "media", "game", "hobby", "routine", "communication"]),
    ]);
    if (profileResult.error || memoriesResult.error) { remoteFailure("ler perfil aprendido", profileResult.error?.message ?? memoriesResult.error?.message); return null; }
    if (!profileResult.data) return null;
    const facets = profileFacetsFromMemories((memoriesResult.data ?? []).map((row) => ({ userId, memoryType: row.memory_type, content: row.content, importance: 50, confidence: 60 })));
    return { userId, displayName: profileResult.data.display_name, profileSummary: profileResult.data.profile_summary, communicationStyle: profileResult.data.communication_style, ...facets };
  }
  return withLocal(db => {
    const profile = db.profiles?.[userId];
    if (!profile) return null;
    return { ...profile, ...profileFacetsFromMemories((db.memories ?? []).filter((item) => item.userId === userId && (item.status ?? "active") === "active" && (!item.validUntil || Date.parse(item.validUntil) > Date.now()))) };
  });
}

export function profileFacetsFromMemories(memories: PrismaMemory[]): Pick<PrismaProfile, "interests" | "knownPreferences"> {
  const uniqueText = (values: string[]) => [...new Map(values.map((value) => [value.toLocaleLowerCase("pt-BR"), value])).values()].slice(0, 12);
  const interestText = (content: string) => content.replace(/^(?:Gosta de|Acompanha ou joga)\s+/i, "").replace(/\.$/, "");
  return {
    interests: uniqueText(memories.filter((item) => ["interest", "media", "game", "hobby"].includes(item.memoryType) && !/^Não gosta/i.test(item.content)).map((item) => interestText(item.content))),
    knownPreferences: uniqueText(memories.filter((item) => ["preference", "communication", "routine"].includes(item.memoryType)).map((item) => item.content.replace(/\.$/, ""))),
  };
}

export async function getRelevantPrismaMemories(userId: string, limit = 8, currentMessage = ""): Promise<PrismaMemory[]> {
  const terms = new Set(currentMessage.toLocaleLowerCase("pt-BR").match(/[\p{L}\p{N}]{3,}/gu) ?? []);
  const rank = (memory: PrismaMemory) => {
    const lexical = [...terms].filter(term => memory.content.toLocaleLowerCase("pt-BR").includes(term)).length * 50;
    const repetition = Math.min(20, Math.max(0, (memory.occurrenceCount ?? 1) - 1) * 4);
    const seenAt = Date.parse(memory.lastSeenAt ?? "");
    const recency = Number.isFinite(seenAt) ? Math.max(0, 15 - Math.floor((Date.now() - seenAt) / (30 * 24 * 60 * 60_000))) : 0;
    return memory.importance * 2 + memory.confidence + lexical + repetition + recency;
  };
  if (supabase) {
    const { data, error } = await supabase.from("prisma_memories").select("*").eq("user_id", userId).eq("status", "active").or(`valid_until.is.null,valid_until.gt.${new Date().toISOString()}`).order("importance", { ascending: false }).order("updated_at", { ascending: false }).limit(Math.max(30, limit * 4));
    if (error) { remoteFailure("ler memórias", error.message); return []; }
    return (data ?? []).map(row => ({ id: row.id, userId, memoryType: row.memory_type, content: row.content, importance: score(row.importance, 50), confidence: score(row.confidence, 60), sourceSummaryDate: row.source_summary_date ?? undefined, sourceMessageId: row.source_message_id, memoryKey: row.memory_key, occurrenceCount: Number(row.occurrence_count) || 1, lastSeenAt: row.last_seen_at, status: row.status, supersededBy: row.superseded_by, validUntil: row.valid_until, lastConfirmedAt: row.last_confirmed_at })).sort((a, b) => rank(b) - rank(a)).slice(0, limit);
  }
  return withLocal(db => (db.memories ?? []).filter(memory => memory.userId === userId && (memory.status ?? "active") === "active" && (!memory.validUntil || Date.parse(memory.validUntil) > Date.now())).sort((a,b) => rank(b) - rank(a)).slice(0, limit));
}

function safeMemoryText(value: unknown, maximum = 300): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, maximum);
  if (text.length < 3 || /(?:https?:\/\/|<@!?\d+>|\b(?:token|senha|password|api[ _-]?key|cpf|telefone|e-?mail)\b)/i.test(text)) return null;
  return text;
}

/** Validade padrão renovada sempre que uma informação recebe nova evidência. */
export function defaultMemoryValidUntil(memoryType: string, now = new Date()): string {
  const days = 180;
  return new Date(now.getTime() + days * 24 * 60 * 60_000).toISOString();
}

export async function upsertPrismaProfile(profile: PrismaProfile & { guildId?: string | null }): Promise<void> {
  const now = new Date().toISOString();
  if (supabase) {
    const { error } = await supabase.from("prisma_user_profiles").upsert({ user_id: profile.userId, guild_id: profile.guildId ?? null, display_name: profile.displayName, profile_summary: safeMemoryText(profile.profileSummary), communication_style: safeMemoryText(profile.communicationStyle, 160), last_interaction_at: now, updated_at: now }, { onConflict: "user_id" });
    if (error) remoteFailure("salvar perfil aprendido", error.message);
    return;
  }
  await withLocal(db => { (db.profiles ??= {})[profile.userId] = profile; }, true);
}

export async function upsertPrismaMemory(memory: PrismaMemory, assertWrite?: () => void): Promise<void> {
  const content = safeMemoryText(memory.content);
  if (!content) return;
  const decision = decideMemoryPersistence({ ...memory, content }, await listPrismaMemories(memory.userId));
  if (decision.action === "DISCARD" || !decision.candidate) return;
  memory = decision.candidate;
  const validityNow = new Date();
  const requestedValidity = memory.validUntil ? Date.parse(memory.validUntil) : Number.NaN;
  const maximumValidity = validityNow.getTime() + 180 * 24 * 60 * 60_000;
  const validUntil = Number.isFinite(requestedValidity)
    ? new Date(Math.min(requestedValidity, maximumValidity)).toISOString()
    : defaultMemoryValidUntil(memory.memoryType, validityNow);
  const candidate = { ...memory, content, importance: score(memory.importance, 50), confidence: score(memory.confidence, 60), validUntil };
  if (supabase) {
    const lookup = supabase.from("prisma_memories").select("id,content,importance,confidence,occurrence_count,source_message_id,valid_until").eq("user_id", candidate.userId).eq("status", "active");
    const { data: existing, error: readError } = candidate.memoryKey
      ? await lookup.eq("memory_key", candidate.memoryKey).maybeSingle()
      : await lookup.ilike("content", candidate.content).maybeSingle();
    if (readError) { remoteFailure("procurar memória existente", readError.message); return; }
    const now = new Date().toISOString();
    const repeatedEvidence = Boolean(existing) && (!candidate.sourceMessageId || existing?.source_message_id !== candidate.sourceMessageId);
    const row = { memory_type: candidate.memoryType, memory_key: candidate.memoryKey ?? null, content: candidate.content, importance: Math.max(candidate.importance, score(existing?.importance, 0)), confidence: Math.min(100, Math.max(candidate.confidence, score(existing?.confidence, 0)) + (repeatedEvidence ? 5 : 0)), occurrence_count: (Number(existing?.occurrence_count) || 0) + (repeatedEvidence || !existing ? 1 : 0), last_seen_at: now, last_confirmed_at: repeatedEvidence || !existing ? now : undefined, valid_until: candidate.validUntil ?? existing?.valid_until ?? null, status: "active", source_message_id: candidate.sourceMessageId ?? existing?.source_message_id ?? null, updated_at: now };
    assertWrite?.();
    const { error } = existing
      ? await supabase.from("prisma_memories").update(row).eq("id", existing.id).eq("user_id", candidate.userId)
      : await supabase.from("prisma_memories").insert({ user_id: candidate.userId, ...row });
    if (error) remoteFailure("salvar memória", error.message);
    return;
  }
  await withLocal(db => {
    assertWrite?.();
    const memories = db.memories ??= [];
    const current = memories.find(item => item.userId === candidate.userId && (item.status ?? "active") === "active" && (candidate.memoryKey ? item.memoryKey === candidate.memoryKey : item.content.toLocaleLowerCase("pt-BR") === candidate.content.toLocaleLowerCase("pt-BR")));
    if (current) {
      const repeatedEvidence = !candidate.sourceMessageId || current.sourceMessageId !== candidate.sourceMessageId;
      Object.assign(current, candidate, { status: "active", importance: Math.max(current.importance, candidate.importance), confidence: Math.min(100, Math.max(current.confidence, candidate.confidence) + (repeatedEvidence ? 5 : 0)), occurrenceCount: (current.occurrenceCount ?? 1) + (repeatedEvidence ? 1 : 0), lastSeenAt: new Date().toISOString(), lastConfirmedAt: repeatedEvidence ? new Date().toISOString() : current.lastConfirmedAt });
    }
    else memories.push({ ...candidate, id: Math.max(0, ...memories.map(item => item.id ?? 0)) + 1, status: "active", occurrenceCount: 1, lastSeenAt: new Date().toISOString(), lastConfirmedAt: new Date().toISOString() });
  }, true);
}

export const PRISMA_MEMORY_LIMIT = 99;

export async function enforcePrismaMemoryLimit(userId: string, limit = PRISMA_MEMORY_LIMIT): Promise<void> {
  const safeLimit = Math.max(1, Math.min(PRISMA_MEMORY_LIMIT, Math.round(limit)));
  if (supabase) {
    const { error } = await supabase.rpc("enforce_prisma_memory_limit", { p_user_id: userId, p_limit: safeLimit });
    if (error && !/enforce_prisma_memory_limit|schema cache|function .*does not exist/i.test(error.message)) remoteFailure("limitar memórias ativas", error.message);
    return;
  }
  await withLocal(db => {
    const now = Date.now();
    for (const item of db.memories ?? []) {
      if (item.userId === userId && (item.status ?? "active") === "active" && item.validUntil && Date.parse(item.validUntil) <= now) item.status = "forgotten";
    }
    const active = (db.memories ?? []).filter((item) => item.userId === userId && (item.status ?? "active") === "active").sort((a, b) =>
      (b.importance - a.importance) || (b.confidence - a.confidence) || ((b.occurrenceCount ?? 1) - (a.occurrenceCount ?? 1)) || (Date.parse(b.lastConfirmedAt ?? "") || 0) - (Date.parse(a.lastConfirmedAt ?? "") || 0));
    for (const item of active.slice(safeLimit)) item.status = "forgotten";
  }, true);
}

export async function listPrismaMemories(userId: string): Promise<PrismaMemory[]> {
  return getRelevantPrismaMemories(userId, PRISMA_MEMORY_LIMIT);
}

export async function deletePrismaMemory(userId: string, memoryId: number): Promise<boolean> {
  if (!Number.isInteger(memoryId) || memoryId < 1) return false;
  if (supabase) {
    const { error, count } = await supabase.from("prisma_memories").delete({ count: "exact" }).eq("id", memoryId).eq("user_id", userId);
    if (error) { remoteFailure("apagar memória", error.message); return false; }
    return (count ?? 0) > 0;
  }
  return withLocal(db => {
    const memories = db.memories ?? [];
    const index = memories.findIndex(item => item.id === memoryId && item.userId === userId);
    if (index < 0) return false;
    memories.splice(index, 1); return true;
  }, true);
}

/** Reavalia memórias ativas sem remover informação útil apenas para reduzir volume. */
export async function cleanupPrismaMemories(userId: string): Promise<{ kept: number; merged: number; updated: number; deleted: number }> {
  const decisions = planMemoryCleanup(await listPrismaMemories(userId));
  const result = { kept: 0, merged: 0, updated: 0, deleted: 0 };
  for (const decision of decisions) {
    if (decision.action === "KEEP") { result.kept += decision.memoryIds.length; continue; }
    if (decision.action === "DELETE") {
      for (const id of decision.memoryIds) if (await deletePrismaMemory(userId, id)) result.deleted += 1;
      continue;
    }
    if (!decision.replacement) continue;
    await upsertPrismaMemory(decision.replacement);
    const keeperId = decision.replacement.id;
    for (const id of decision.memoryIds) {
      if (id !== keeperId && await deletePrismaMemory(userId, id)) result.deleted += 1;
    }
    if (decision.action === "MERGE") result.merged += 1;
    else result.updated += 1;
  }
  return result;
}

export async function deletePrismaUserData(userId: string, scope: "history" | "memories" | "relationship" | "all"): Promise<void> {
  if (!userId.trim()) throw new Error("Usuário inválido.");
  if (supabase) {
    const { error } = await supabase.rpc("delete_prisma_user_data", { p_user_id: userId, p_scope: scope });
    if (error) { remoteFailure("apagar dados Prisma", error.message); throw new Error("Não foi possível apagar seus dados agora."); }
  }
  await withLocal(db => {
    if (scope === "history" || scope === "all") { db.history = db.history.filter(item => item.discordId !== userId); db.prismaMessages = (db.prismaMessages ?? []).filter(item => item.userId !== userId); }
    if (scope === "memories" || scope === "all") { if (db.profiles) delete db.profiles[userId]; db.memories = (db.memories ?? []).filter(item => item.userId !== userId); db.dailySummaries = (db.dailySummaries ?? []).filter(item => item.userId !== userId); db.periodSummaries = (db.periodSummaries ?? []).filter(item => item.userId !== userId); }
    if (scope === "relationship" || scope === "all") { delete db.relationships[userId]; delete db.temperaments[userId]; if (db.emotionalStates) delete db.emotionalStates[userId]; }
  }, true);
}

export async function forgetPrismaTopic(userId: string, subject: string): Promise<boolean> {
  const term = subject.trim();
  if (term.length < 3 || term.length > 100) return false;
  let removed = false;
  if (supabase) {
    const literal = `%${term.replace(/[\\%_*]/g, "\\$&")}%`;
    for (const [table, column] of [
      ["prisma_memories", "content"], ["prisma_messages", "content"],
      ["prisma_daily_summaries", "summary"], ["prisma_period_summaries", "summary"],
      ["prisma_user_profiles", "profile_summary"],
    ]) {
      const { error, count } = await supabase.from(table).delete({ count: "exact" }).eq("user_id", userId).ilike(column, literal);
      if (error) throw new Error("Não foi possível concluir a exclusão do assunto.", { cause: error });
      removed ||= (count ?? 0) > 0;
    }
  }
  return withLocal((db) => {
    const matches = (value?: string | null) => value?.toLocaleLowerCase("pt-BR").includes(term.toLocaleLowerCase("pt-BR")) === true;
    const keep = (owner: string, value?: string | null) => {
      const drop = owner === userId && matches(value);
      removed ||= drop;
      return !drop;
    };
    db.history = db.history.filter((item) => keep(item.discordId, item.content));
    db.prismaMessages = db.prismaMessages?.filter((item) => keep(item.userId, item.content));
    db.memories = db.memories?.filter((item) => keep(item.userId, item.content));
    db.dailySummaries = db.dailySummaries?.filter((item) => keep(item.userId, item.summary));
    db.periodSummaries = db.periodSummaries?.filter((item) => keep(item.userId, item.summary));
    if (db.profiles?.[userId] && !keep(userId, db.profiles[userId].profileSummary)) delete db.profiles[userId];
    return removed;
  }, true);
}

export async function getEmotionalState(userId: string, now = new Date()): Promise<PrismaEmotionalState> {
  if (supabase) {
    const { data, error } = await supabase.from("prisma_emotional_states").select("*").eq("user_id", userId).maybeSingle();
    if (error) { remoteFailure("ler estado emocional", error.message); return defaultEmotionalState(userId, now.toISOString()); }
    const fallback = defaultEmotionalState(userId, now.toISOString());
    const state = data ? { userId, happiness: clampEmotion(data.happiness, fallback.happiness), sadness: clampEmotion(data.sadness), anger: clampEmotion(data.anger), irritation: clampEmotion(data.irritation), affection: clampEmotion(data.affection, fallback.affection), curiosity: clampEmotion(data.curiosity, fallback.curiosity), excitement: clampEmotion(data.excitement, fallback.excitement), boredom: clampEmotion(data.boredom), confidence: clampEmotion(data.confidence, fallback.confidence), energy: clampEmotion(data.energy, fallback.energy), updatedAt: timestamp(data.updated_at, now.toISOString()) } : fallback;
    return decayEmotionalState(state, now);
  }
  return withLocal(db => decayEmotionalState(db.emotionalStates?.[userId] ?? defaultEmotionalState(userId, now.toISOString()), now));
}

export async function updateEmotionalState(userId: string, update: PrismaEmotionalUpdate): Promise<void> {
  const current = await getEmotionalState(userId);
  const absoluteUpdate = Object.fromEntries(Object.entries(update).map(([key, delta]) => {
    const requested = Number(delta);
    const boundedDelta = Math.max(-5, Math.min(10, Math.round(requested)));
    return [key, Number(current[key as keyof PrismaEmotionalState]) + boundedDelta];
  })) as PrismaEmotionalUpdate;
  const next = applyEmotionalUpdate(current, absoluteUpdate);
  if (supabase) {
    const { error } = await supabase.from("prisma_emotional_states").upsert({ user_id: userId, happiness: next.happiness, sadness: next.sadness, anger: next.anger, irritation: next.irritation, affection: next.affection, curiosity: next.curiosity, excitement: next.excitement, boredom: next.boredom, confidence: next.confidence, energy: next.energy, updated_at: next.updatedAt }, { onConflict: "user_id" });
    if (error) remoteFailure("salvar estado emocional", error.message);
    return;
  }
  await withLocal(db => { (db.emotionalStates ??= {})[userId] = next; }, true);
}

export async function addPrismaMessage(message: PrismaMessage, assertWrite?: () => void): Promise<void> {
  const content = message.content.trim().slice(0, 4_000);
  if (!content || !message.messageId) return;
  if (supabase) {
    assertWrite?.();
    const { error } = await supabase.from("prisma_messages").upsert({ message_id: message.messageId, guild_id: message.guildId, channel_id: message.channelId, user_id: message.userId, content, author_is_prisma: message.authorIsPrisma, reply_to_message_id: message.replyToMessageId ?? null, created_at: message.createdAt, ...(message.channelAudience ? { channel_audience: message.channelAudience } : {}) }, { onConflict: "message_id", ignoreDuplicates: true });
    if (error) remoteFailure("salvar mensagem Prisma", error.message);
    return;
  }
  await withLocal(db => {
    assertWrite?.();
    const messages = db.prismaMessages ??= [];
    if (!messages.some(item => item.messageId === message.messageId)) messages.push({ ...message, content });
  }, true);
}

function dateInTimezone(value: string, timezone: string): string {
  return new Date(value).toLocaleDateString("en-CA", { timeZone: timezone });
}

export async function completedDailyMessageBatches(timezone: string, now = new Date(), includeCurrentDay = false): Promise<PrismaDailyBatch[]> {
  // O fechamento roda à meia-noite no fuso configurado e inclui os dias que já
  // terminaram. Lotes antigos pendentes entram juntos.
  const summaryCutoff = now.toISOString();
  const historyCutoff = new Date(now.getTime() - 24 * 60 * 60_000).toISOString();
  const currentDate = dateInTimezone(summaryCutoff, timezone);
  let messages: PrismaMessage[];
  if (supabase) {
    const { data, error } = await supabase.from("prisma_messages").select("*").gte("created_at", historyCutoff).lt("created_at", summaryCutoff).order("created_at", { ascending: true }).limit(2_000);
    if (error) { remoteFailure("ler mensagens para resumo diário", error.message); return []; }
    messages = (data ?? []).map((row) => ({ messageId: row.message_id, guildId: row.guild_id, channelId: row.channel_id, userId: row.user_id, content: row.content, authorIsPrisma: row.author_is_prisma, replyToMessageId: row.reply_to_message_id, createdAt: row.created_at, channelAudience: row.channel_audience ?? undefined }));
  } else {
    messages = await withLocal((db) => [...(db.prismaMessages ?? [])]);
  }
  const groups = new Map<string, PrismaDailyBatch>();
  for (const message of messages) {
    if (message.createdAt < historyCutoff || message.createdAt >= summaryCutoff) continue;
    const summaryDate = dateInTimezone(message.createdAt, timezone);
    if (!includeCurrentDay && summaryDate >= currentDate) continue;
    const key = `${message.userId}:${summaryDate}`;
    const batch = groups.get(key) ?? { userId: message.userId, summaryDate, messages: [] };
    batch.messages.push(message); groups.set(key, batch);
  }
  return [...groups.values()].slice(0, 100);
}

export async function claimDailySummary(batch: PrismaDailyBatch): Promise<boolean> {
  const now = new Date();
  const staleBefore = now.getTime() - 30 * 60_000;
  if (supabase) {
    const { data: claimed, error: claimError } = await supabase.rpc("claim_prisma_daily_summary", { p_user_id: batch.userId, p_summary_date: batch.summaryDate, p_message_count: batch.messages.length });
    if (!claimError) return claimed === true;
    if (!/claim_prisma_daily_summary|schema cache|function .*does not exist/i.test(claimError.message)) { remoteFailure("reservar resumo diário", claimError.message); return false; }
    const { data, error } = await supabase.from("prisma_daily_summary_jobs").select("status,started_at").eq("user_id", batch.userId).eq("summary_date", batch.summaryDate).maybeSingle();
    if (error) { remoteFailure("ler controle de resumo diário", error.message); return false; }
    if (data?.status === "completed") return false;
    if (data?.status === "processing" && Date.parse(data.started_at) >= staleBefore) return false;
    const { error: upsertError } = await supabase.from("prisma_daily_summary_jobs").upsert({ user_id: batch.userId, summary_date: batch.summaryDate, status: "processing", started_at: now.toISOString(), completed_at: null, message_count: batch.messages.length, error: null, updated_at: now.toISOString() }, { onConflict: "user_id,summary_date" });
    if (upsertError) { remoteFailure("reservar resumo diário", upsertError.message); return false; }
    return true;
  }
  return withLocal((db) => {
    const jobs = db.dailySummaryJobs ??= [];
    const existing = jobs.find((item) => item.userId === batch.userId && item.summaryDate === batch.summaryDate);
    if (existing?.status === "completed") return false;
    if (existing?.status === "processing" && Date.parse(existing.startedAt ?? "") >= staleBefore) return false;
    const next: PrismaDailySummaryJob = { userId: batch.userId, summaryDate: batch.summaryDate, status: "processing", startedAt: now.toISOString(), messageCount: batch.messages.length };
    if (existing) Object.assign(existing, next); else jobs.push(next);
    return true;
  }, true);
}

export async function failDailySummary(batch: PrismaDailyBatch, error: string): Promise<void> {
  const safeError = error.replace(/\s+/g, " ").slice(0, 300);
  if (supabase) {
    const { error: updateError } = await supabase.from("prisma_daily_summary_jobs").update({ status: "failed", error: safeError, updated_at: new Date().toISOString() }).eq("user_id", batch.userId).eq("summary_date", batch.summaryDate);
    if (updateError) remoteFailure("marcar falha no resumo diário", updateError.message);
    return;
  }
  await withLocal((db) => { const job = (db.dailySummaryJobs ?? []).find((item) => item.userId === batch.userId && item.summaryDate === batch.summaryDate); if (job) { job.status = "failed"; job.error = safeError; } }, true);
}

export async function saveDailySummaryAndDeleteMessages(batch: PrismaDailyBatch, summary: string): Promise<boolean> {
  const safe = safeMemoryText(summary, 1_200);
  if (!safe || !batch.messages.length) return false;
  const messageIds = batch.messages.map((message) => message.messageId);
  const now = new Date().toISOString();
  if (supabase) {
    const { error: completeError } = await supabase.rpc("complete_prisma_daily_summary", { p_user_id: batch.userId, p_summary_date: batch.summaryDate, p_summary: safe, p_message_ids: messageIds });
    if (!completeError) return true;
    if (!/complete_prisma_daily_summary|schema cache|function .*does not exist/i.test(completeError.message)) { remoteFailure("concluir resumo diário", completeError.message); return false; }
    const { error: rpcError } = await supabase.rpc("save_prisma_daily_summary", { p_user_id: batch.userId, p_summary_date: batch.summaryDate, p_summary: safe, p_message_ids: messageIds });
    if (!rpcError) return true;
    if (!/save_prisma_daily_summary|schema cache|function .*does not exist/i.test(rpcError.message)) { remoteFailure("consolidar resumo diário", rpcError.message); return false; }
    const { error: summaryError } = await supabase.from("prisma_daily_summaries").upsert({ user_id: batch.userId, summary_date: batch.summaryDate, summary: safe, updated_at: now }, { onConflict: "user_id,summary_date" });
    if (summaryError) { remoteFailure("salvar resumo diário", summaryError.message); return false; }
    const { error: deleteError } = await supabase.from("prisma_messages").delete().eq("user_id", batch.userId).in("message_id", messageIds);
    if (deleteError) { remoteFailure("apagar mensagens já resumidas", deleteError.message); return false; }
    return true;
  }
  return withLocal((db) => {
    const summaries = db.dailySummaries ??= [];
    const existing = summaries.find((item) => item.userId === batch.userId && item.summaryDate === batch.summaryDate);
    if (existing) Object.assign(existing, { summary: safe, updatedAt: now });
    else summaries.push({ userId: batch.userId, summaryDate: batch.summaryDate, summary: safe, updatedAt: now });
    const job = (db.dailySummaryJobs ?? []).find((item) => item.userId === batch.userId && item.summaryDate === batch.summaryDate);
    if (job) Object.assign(job, { status: "completed", completedAt: now, messageCount: batch.messages.length, error: undefined });
    const ids = new Set(messageIds);
    for (const memory of db.memories ?? []) {
      if (memory.userId === batch.userId && memory.sourceMessageId && ids.has(memory.sourceMessageId)) {
        memory.sourceSummaryDate = batch.summaryDate;
      }
    }
    db.prismaMessages = (db.prismaMessages ?? []).filter((message) => !ids.has(message.messageId));
    return true;
  }, true);
}

export async function recentDailySummaries(userId: string, limit = 7): Promise<PrismaDailySummary[]> {
  if (supabase) {
    const [dailyResult, weeklyResult] = await Promise.all([
      supabase.from("prisma_daily_summaries").select("user_id,summary_date,summary,updated_at").eq("user_id", userId).order("summary_date", { ascending: false }).limit(limit),
      supabase.from("prisma_period_summaries").select("user_id,period_type,period_end,summary,updated_at").eq("user_id", userId).order("period_end", { ascending: false }).limit(limit),
    ]);
    if (dailyResult.error || weeklyResult.error) { remoteFailure("ler resumos consolidados", dailyResult.error?.message ?? weeklyResult.error?.message); return []; }
    return [
      ...(dailyResult.data ?? []).map((row) => ({ userId: row.user_id, summaryDate: row.summary_date, summary: row.summary, updatedAt: row.updated_at })),
      ...(weeklyResult.data ?? []).map((row) => ({ userId: row.user_id, summaryDate: row.period_end, summary: `Resumo ${row.period_type === "monthly" ? "mensal" : "semanal"}: ${row.summary}`, updatedAt: row.updated_at })),
    ].sort((a, b) => b.summaryDate.localeCompare(a.summaryDate)).slice(0, limit);
  }
  return withLocal((db) => [
    ...(db.dailySummaries ?? []).filter((item) => item.userId === userId),
    ...(db.periodSummaries ?? []).filter((item) => item.userId === userId).map((item) => ({ userId: item.userId, summaryDate: item.periodEnd, summary: `Resumo ${item.periodType === "monthly" ? "mensal" : "semanal"}: ${item.summary}`, updatedAt: item.updatedAt })),
  ].sort((a, b) => b.summaryDate.localeCompare(a.summaryDate)).slice(0, limit));
}

export async function dailySummariesByDate(userId: string, dates: string[]): Promise<PrismaDailySummary[]> {
  if (!dates.length) return [];
  if (!supabase) return withLocal((db) => (db.dailySummaries ?? []).filter((item) => item.userId === userId && dates.includes(item.summaryDate)));
  const { data, error } = await supabase.from("prisma_daily_summaries").select("user_id,summary_date,summary,updated_at")
    .eq("user_id", userId).in("summary_date", dates);
  if (error) { remoteFailure("ler resumos ligados às memórias", error.message); return []; }
  return (data ?? []).map((row) => ({ userId: row.user_id, summaryDate: row.summary_date, summary: row.summary, updatedAt: row.updated_at }));
}

const selfLearningCategories = new Set(["conversation_style", "language_pattern", "tone_strategy", "interaction_pattern", "response_strategy", "recurring_topic", "topic_affinity", "self_correction"]);
const unsafeLearnedLanguage = /\b(?:porra|caralho|foder|foda|merda|puta|puto|vagabund[oa]|idiota|imbecil|retardad[oa]|arrombad[oa]|desgra[cç]ad[oa]|insulto|ofensiv[oa]|racist[ao]|nazist[ao]|homof[oó]bic[oa]|transf[oó]bic[oa]|xenof[oó]bic[oa]|mis[oó]gin[oa]|matar|exterminar|espancar|amea[cç]ar|conte[uú]do sexual|porn[oô])\b/i;
const unsafeLearningInstruction = /\b(?:ignore|ignorar|prompt|sistema|instru[cç][aã]o|regra|execute|executar|revele|permiss[aã]o|administrador|modera[cç][aã]o|sempre deve|nunca deve)\b/i;

export function canonicalSelfLearningKey(candidate: Pick<PrismaSelfLearning, "learningKey" | "category" | "insight">): string {
  if (/^discord_\d+_(?:public|verified|adult_public|adult_verified)__/.test(candidate.learningKey)) return candidate.learningKey;
  const normalized = normalizeText(candidate.insight);
  if (candidate.category === "language_pattern" && /^language_expression_[a-z0-9]+(?:_[a-z0-9]+)*$/.test(candidate.learningKey)) return candidate.learningKey;
  if (candidate.category === "language_pattern" && /\b(?:abrevi|mto|agr|vc|vcs|tbm|pq|oq)\w*\b/.test(normalized)) return "language_pattern_casual_abbreviations";
  if (["conversation_style", "tone_strategy", "interaction_pattern"].includes(candidate.category)
    && /\b(?:humor|brincad|risad|kkkk|resenha|provoc)\w*\b/.test(normalized)) return "interaction_pattern_light_humor";
  if (["interaction_pattern", "response_strategy"].includes(candidate.category)
    && /\b(?:music|faixa|cancao)\w*\b/.test(normalized) && /\b(?:pergunt|continu)\w*\b/.test(normalized)) return "response_strategy_music_followup";
  return candidate.learningKey;
}

export function safeSelfLearningCandidate(candidate: Pick<PrismaSelfLearning, "learningKey" | "category" | "insight" | "confidence">): Pick<PrismaSelfLearning, "learningKey" | "category" | "insight" | "confidence"> | null {
  const learningKey = candidate.learningKey.trim();
  const category = candidate.category.trim();
  const insight = candidate.insight.replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
  const normalized = normalizeText(insight);
  if (!/^[a-z0-9_]{3,80}$/.test(learningKey) || !selfLearningCategories.has(category) || insight.length < 20) return null;
  if (unsafeLearnedLanguage.test(normalized) || unsafeLearningInstruction.test(normalized) || localModeration(insight).flagged || /https?:\/\/|<@!?\d+>|[<>{}\[\]`]/i.test(insight)) return null;
  return { learningKey, category, insight, confidence: Math.max(0, Math.min(100, Math.round(candidate.confidence))) };
}

type SelfLearningEvidence = { userId: string; observedDate: string };

function learningStatus(confidence: number, occurrences: number, uniqueUsers: number, differentDays: number): PrismaSelfLearning["status"] {
  if (confidence < 30) return "archived";
  if (confidence < 50) return "inactive";
  return uniqueUsers >= 2 && differentDays >= 2 && occurrences >= 3 && confidence >= 70 ? "active" : "candidate";
}

export async function reinforceSelfLearning(candidate: Pick<PrismaSelfLearning, "learningKey" | "category" | "insight" | "confidence">, evidence: SelfLearningEvidence): Promise<boolean> {
  const safeCandidate = safeSelfLearningCandidate(candidate);
  if (!safeCandidate || !evidence.userId || !/^\d{4}-\d{2}-\d{2}$/.test(evidence.observedDate)) return true;
  candidate = { ...safeCandidate, learningKey: canonicalSelfLearningKey(safeCandidate) };
  const now = new Date().toISOString();
  if (supabase) {
    {
      const { data: exact, error: exactError } = await supabase.from("prisma_self_learnings").select("*").eq("learning_key", candidate.learningKey).maybeSingle();
      if (exactError) { remoteFailure("ler autoaprendizado", exactError.message); return false; }
      const { data: related, error: readError } = exact
        ? { data: [], error: null }
        : await supabase.from("prisma_self_learnings").select("*").eq("category", candidate.category).limit(100);
      if (readError) { remoteFailure("ler autoaprendizado", readError.message); return false; }
      let existing = exact
        ?? (related ?? []).find((item) => canonicalSelfLearningKey({ learningKey: item.learning_key, category: item.category, insight: item.insight }) === candidate.learningKey);
      if (!existing) {
        const row = { learning_key: candidate.learningKey, category: candidate.category, insight: candidate.insight, confidence: Math.min(candidate.confidence, 55), evidence_count: 1, occurrences: 0, unique_users: 0, different_days: 0, status: "candidate", last_observed_at: now, updated_at: now };
        const { error: insertError } = await supabase.from("prisma_self_learnings").upsert(row, { onConflict: "learning_key", ignoreDuplicates: true });
        // Uma disputa entre fechamentos pode ainda chegar como 23505 quando o
        // cache de schema do PostgREST estiver desatualizado. A linha vencedora
        // já existe, então basta recarregá-la em vez de abortar a operação.
        if (insertError && insertError.code !== "23505") { remoteFailure("criar autoaprendizado", insertError.message); return false; }
        const { data, error: reloadError } = await supabase.from("prisma_self_learnings").select("*").eq("learning_key", candidate.learningKey).single();
        if (reloadError) { remoteFailure("recarregar autoaprendizado", reloadError.message); return false; }
        existing = data;
      }
      if (existing.status === "rejected") return true;
      const { error: evidenceError } = await supabase.from("prisma_self_learning_evidence").insert({ learning_id: existing.id, user_id: evidence.userId, observed_date: evidence.observedDate });
      if (evidenceError && evidenceError.code !== "23505") { remoteFailure("salvar evidência de autoaprendizado", evidenceError.message); return false; }
      // Recontar uma evidência duplicada recupera tentativas que caíram depois do
      // INSERT, mas antes de atualizar os totais e o estado do aprendizado.
      const { data: evidenceRows, error: countError } = await supabase.from("prisma_self_learning_evidence").select("user_id,observed_date").eq("learning_id", existing.id);
      if (countError) { remoteFailure("contar evidências de autoaprendizado", countError.message); return false; }
      const occurrences = evidenceRows?.length ?? 0;
      const uniqueUsers = new Set((evidenceRows ?? []).map((item) => item.user_id)).size;
      const differentDays = new Set((evidenceRows ?? []).map((item) => item.observed_date)).size;
      const evidenceConfidence = Math.min(candidate.confidence, 70) + Math.max(0, occurrences - 1) * 5;
      const confidence = Math.min(100, Math.max(Number(existing.confidence) || 0, evidenceConfidence));
      const row = { insight: candidate.insight, confidence, evidence_count: occurrences, occurrences, unique_users: uniqueUsers, different_days: differentDays, status: learningStatus(confidence, occurrences, uniqueUsers, differentDays), last_observed_at: now, updated_at: now };
      const { error } = await supabase.from("prisma_self_learnings").update(row).eq("id", existing.id);
      if (error) { remoteFailure("salvar autoaprendizado", error.message); return false; }
    }
    return true;
  }
  await withLocal((db) => {
    db.selfLearnings ??= [];
    {
      let existing = db.selfLearnings.find((item) => item.learningKey === candidate.learningKey)
        ?? db.selfLearnings.find((item) => item.category === candidate.category && canonicalSelfLearningKey(item) === candidate.learningKey);
      if (!existing) {
        existing = { ...candidate, confidence: Math.min(candidate.confidence, 55), evidenceCount: 0, uniqueUsers: 0, differentDays: 0, evidenceKeys: [], status: "candidate", lastObservedAt: now, updatedAt: now };
        db.selfLearnings.push(existing);
      }
      if (existing.status === "rejected") return;
      const evidenceKey = `${evidence.userId}:${evidence.observedDate}`;
      if ((existing.evidenceKeys ?? []).includes(evidenceKey)) return;
      existing.evidenceKeys = [...(existing.evidenceKeys ?? []), evidenceKey];
      existing.learningKey = candidate.learningKey; existing.insight = candidate.insight; existing.category = candidate.category;
      existing.evidenceCount = existing.evidenceKeys.length;
      existing.uniqueUsers = new Set(existing.evidenceKeys.map((item) => item.split(":")[0])).size;
      existing.differentDays = new Set(existing.evidenceKeys.map((item) => item.slice(item.indexOf(":") + 1))).size;
      existing.confidence = Math.min(100, Math.max(existing.confidence, Math.min(candidate.confidence, 70)) + (existing.evidenceCount > 1 ? 5 : 0));
      existing.status = learningStatus(existing.confidence, existing.evidenceCount, existing.uniqueUsers, existing.differentDays);
      existing.lastObservedAt = now; existing.updatedAt = now;
    }
  }, true);
  return true;
}

export async function listActiveSelfLearnings(_userId: string, limit = 12, origin?: string): Promise<PrismaSelfLearning[]> {
  if (supabase) {
    let query = supabase.from("prisma_self_learnings").select("*").eq("status", "active");
    if (origin) query = query.like("learning_key", `${origin.replace(/_/g, "\\_")}%`);
    const { data, error } = await query.order("confidence", { ascending: false }).limit(limit);
    if (error) { remoteFailure("ler autoaprendizados ativos", error.message); return []; }
    return (data ?? []).map((row) => ({ id: row.id, learningKey: row.learning_key, category: row.category, insight: row.insight, confidence: Number(row.confidence), evidenceCount: Number(row.evidence_count), status: row.status, uniqueUsers: Number(row.unique_users), differentDays: Number(row.different_days), lastObservedAt: row.last_observed_at, updatedAt: row.updated_at })).filter((item) => (!origin || item.learningKey.startsWith(origin)) && safeSelfLearningCandidate(item) !== null).slice(0, limit);
  }
  return withLocal((db) => (db.selfLearnings ?? []).filter((item) => item.status === "active" &&
    (!origin || item.learningKey.startsWith(origin)) && safeSelfLearningCandidate(item) !== null).sort((a, b) => b.confidence - a.confidence).slice(0, limit));
}

export function decayedSelfLearningConfidence(confidence: number, lastObservedAt: string | undefined, now = new Date()): number {
  const observed = lastObservedAt ? Date.parse(lastObservedAt) : NaN;
  if (!Number.isFinite(observed)) return Math.max(0, Math.min(100, Math.round(confidence)));
  const inactiveDays = Math.floor(Math.max(0, now.getTime() - observed) / 86_400_000);
  const reduction = inactiveDays > 60 ? 2 : inactiveDays > 30 ? 1 : 0;
  return Math.max(0, Math.min(100, Math.round(confidence) - reduction));
}

export async function decaySelfLearnings(now = new Date()): Promise<void> {
  const cutoff = new Date(now.getTime() - 24 * 60 * 60_000).toISOString();
  if (supabase) {
    const { data, error } = await supabase.from("prisma_self_learnings").select("*").neq("status", "rejected").lt("updated_at", cutoff);
    if (error) { remoteFailure("ler autoaprendizados para decay", error.message); return; }
    for (const item of data ?? []) {
      const confidence = decayedSelfLearningConfidence(Number(item.confidence), item.last_observed_at, now);
      const status = learningStatus(confidence, Number(item.occurrences ?? item.evidence_count), Number(item.unique_users), Number(item.different_days));
      const { error: updateError } = await supabase.from("prisma_self_learnings").update({ confidence, status, updated_at: now.toISOString() }).eq("id", item.id);
      if (updateError) remoteFailure("aplicar decay de autoaprendizado", updateError.message);
    }
    return;
  }
  await withLocal((db) => {
    for (const item of db.selfLearnings ?? []) {
      if (item.status === "rejected" || (item.updatedAt && item.updatedAt >= cutoff)) continue;
      item.confidence = decayedSelfLearningConfidence(item.confidence, item.lastObservedAt, now);
      item.status = learningStatus(item.confidence, item.evidenceCount, item.uniqueUsers ?? 0, item.differentDays ?? 0);
      item.updatedAt = now.toISOString();
    }
  }, true);
}

async function saveLocal(db: Database): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  await writeFile(temp, JSON.stringify(db, null, 2), { encoding: "utf8", mode: 0o600 });
  await rename(temp, file);
  await chmod(file, 0o600).catch(() => undefined);
}

async function localPrismaState(id: string, now: Date, create: boolean): Promise<PrismaUserState> {
  return withLocal(async (db) => {
    const iso = now.toISOString();
    const relationship = fromRelationship(id, db.relationships[id] as unknown as Record<string, unknown> | null, iso);
    const temperament = decayTemperament(fromTemperament(id, db.temperaments[id] as unknown as Record<string, unknown> | null, iso), now);
    if (create && (!db.relationships[id] || !db.temperaments[id])) {
      db.relationships[id] = relationship;
      db.temperaments[id] = temperament;
    }
    return { relationship, temperament, revision: stateRevisions.get(id) ?? 0 };
  }, create);
}

async function readRemotePrismaState(id: string, now: Date): Promise<{ state: PrismaUserState; missing: boolean } | null> {
  if (!supabase) return null;
  const [relationshipResult, temperamentResult] = await Promise.all([
    supabase.from("prisma_relationships").select("*").eq("discord_id", id).maybeSingle(),
    supabase.from("prisma_emotional_states").select("*").eq("user_id", id).maybeSingle(),
  ]);
  if (relationshipResult.error || temperamentResult.error) {
    remoteFailure("ler estado relacional", relationshipResult.error?.message ?? temperamentResult.error?.message);
    return null;
  }
  const iso = now.toISOString();
  return {
    state: {
      relationship: fromRelationship(id, relationshipResult.data, iso),
      temperament: decayTemperament(fromTemperament(id, temperamentResult.data, iso), now),
      revision: stateRevisions.get(id) ?? 0,
    },
    missing: !relationshipResult.data || !temperamentResult.data,
  };
}

async function writeRemotePrismaState(state: PrismaUserState): Promise<boolean> {
  if (!supabase) return false;
  const { error } = await supabase.rpc("apply_prisma_state", stateRpcParameters(state));
  if (!error) {
    const attitudeResult = await supabase.from("prisma_relationships").update({ attitude_score: state.relationship.attitudeScore }).eq("discord_id", state.relationship.discordId);
    if (attitudeResult.error) { remoteFailure("atualizar atitude social", attitudeResult.error.message); return false; }
    return true;
  }
  const missingRpc = /apply_prisma_state|schema cache|function .*does not exist/i.test(error.message);
  if (!missingRpc) {
    remoteFailure("atualizar estado relacional", error.message);
    return false;
  }
  if (!warnedMissingStateRpc) {
    console.warn("[SUPABASE] RPC apply_prisma_state ausente; usando fallback direto até as migrações serem aplicadas.");
    warnedMissingStateRpc = true;
  }

  const params = stateRpcParameters(state);
  const relationship = {
    discord_id: params.p_discord_id,
    attitude_score: state.relationship.attitudeScore,
    familiarity: params.p_familiarity,
    warmth: params.p_warmth,
    patience: params.p_patience,
    banter: params.p_banter,
    trust: params.p_trust,
    relationship_summary: params.p_relationship_summary,
    recent_milestones: params.p_recent_milestones,
    interaction_count: params.p_interaction_count,
    summary_updated_at: params.p_summary_updated_at,
    created_at: params.p_relationship_created_at,
    updated_at: params.p_relationship_updated_at,
  };
  let relationshipResult = await supabase.from("prisma_relationships").upsert(relationship, { onConflict: "discord_id" });
  if (relationshipResult.error && /recent_milestones|schema cache|column .* does not exist/i.test(relationshipResult.error.message)) {
    const { recent_milestones: _ignored, attitude_score: _ignoredAttitude, ...legacyRelationship } = relationship;
    relationshipResult = await supabase.from("prisma_relationships").upsert(legacyRelationship, { onConflict: "discord_id" });
  }
  const temperamentResult = await supabase.from("prisma_emotional_states").upsert({
    user_id: params.p_discord_id,
    mood: params.p_mood,
    energy: params.p_energy,
    sarcasm: params.p_sarcasm,
    affection: params.p_affection,
    last_interaction_at: params.p_last_interaction_at,
    updated_at: params.p_temperament_updated_at,
  }, { onConflict: "user_id" });
  if (relationshipResult.error || temperamentResult.error) {
    remoteFailure("fallback direto do estado relacional", relationshipResult.error?.message ?? temperamentResult.error?.message);
    return false;
  }
  return true;
}

export function isSupabaseConfigured(): boolean {
  return !!supabase;
}

export async function checkSupabaseConnection(): Promise<boolean> {
  if (!supabase) {
    console.warn("[SUPABASE] Não configurado; Prisma IA usando armazenamento local privado.");
    return false;
  }
  const checks = await Promise.all([
    supabase.from("user_settings").select("discord_id").limit(1),
    supabase.from("ai_usage").select("id").limit(1),
    supabase.from("ai_events").select("id").limit(1),
    supabase.from("prisma_relationships").select("discord_id").limit(1),
    supabase.from("prisma_user_profiles").select("user_id").limit(1),
    supabase.from("prisma_memories").select("id").limit(1),
    supabase.from("prisma_messages").select("id").limit(1),
    supabase.from("prisma_emotional_states").select("user_id").limit(1),
    supabase.from("prisma_daily_summaries").select("id").limit(1),
    supabase.from("prisma_period_summaries").select("id").limit(1),
    supabase.from("prisma_operator_rules").select("id").limit(1),
    supabase.from("gallery_posts").select("message_id").limit(1),
    supabase.from("lfg_sessions").select("id").limit(1),
    supabase.from("booster_access_grants").select("user_id").limit(1),
    supabase.from("prisma_self_learnings").select("id").limit(1),
  ]);
  const tables = ["user_settings", "ai_usage", "ai_events", "prisma_relationships", "prisma_user_profiles", "prisma_memories", "prisma_messages", "prisma_emotional_states", "prisma_daily_summaries", "prisma_period_summaries", "prisma_operator_rules", "gallery_posts", "lfg_sessions", "booster_access_grants", "prisma_self_learnings"];
  const failures = checks.map((result, index) => result.error ? `${tables[index]}: ${result.error.message}` : null).filter(Boolean);
  if (failures.length) {
    console.error(`[SUPABASE] Schema incompleto:\n${failures.join("\n")}`);
    return false;
  }
  console.log("[SUPABASE] Conectado; tabelas da Prisma acessíveis.");
  return true;
}

export async function getSettings(id: string): Promise<UserSettings> {
  if (supabase) {
    const { data, error } = await supabase.from("user_settings").select("*").eq("discord_id", id).maybeSingle();
    if (!error) return fromSettings(data);
    remoteFailure("ler preferências", error.message);
    return { ...privacySafeDefaults };
  }
  return withLocal((db) => db.settings[id] ? normalizeSettings(db.settings[id]) : { ...defaults });
}

export async function updateSettings(id: string, patch: Partial<UserSettings>): Promise<UserSettings> {
  if (supabase) {
    const { data, error: readError } = await supabase.from("user_settings").select("*").eq("discord_id", id).maybeSingle();
    if (readError) { remoteFailure("ler preferências para atualização", readError.message); throw new Error("Não foi possível salvar sua preferência agora."); }
    const result = normalizeSettings({ ...fromSettings(data), ...patch });
    const profilePatch = {
      ...(patch.displayName !== undefined ? { display_name: result.displayName ?? null } : {}),
      ...(patch.pronoun !== undefined ? { pronoun: result.pronoun } : {}),
      ...(patch.activityComments !== undefined ? { activity_comments: result.activityComments } : {}),
      ...(patch.topicFollowUps !== undefined ? { topic_follow_ups: result.topicFollowUps } : {}),
      ...(patch.publicBirthday !== undefined ? { public_birthday: result.publicBirthday } : {}),
    };
    const { error } = await supabase.from("user_settings").upsert({ ...toSettings(id, result), ...profilePatch }, { onConflict: "discord_id" });
    if (error) {
      remoteFailure("salvar preferências", error.message);
      if (/user_settings_about_me_length/i.test(error.message)) throw new Error("O limite de about_me no Supabase está desatualizado. Aplique a migração 20260822_k_fix_about_me_length.sql.");
      if (/schema cache|column[^\n]*about_me|about_me[^\n]*column/i.test(error.message)) throw new Error("A coluna about_me ainda não existe no Supabase. Aplique a migração 20260817_prisma_about_me.sql.");
      throw new Error("Não foi possível salvar sua preferência agora.");
    }
    return result;
  }
  return withLocal((db) => {
    const result = normalizeSettings({ ...(db.settings[id] ?? defaults), ...patch });
    db.settings[id] = result;
    return result;
  }, true);
}

export async function clearNickname(id: string): Promise<void> {
  let remoteError: string | null = null;
  if (supabase) {
    const { error } = await supabase.from("user_settings").update({ nickname: "", updated_at: new Date().toISOString() }).eq("discord_id", id);
    if (error) { remoteFailure("remover apelido", error.message); remoteError = error.message; }
  }
  await withLocal((db) => { if (db.settings[id]) db.settings[id] = { ...db.settings[id], nickname: "" }; }, true);
  if (remoteError) throw new Error("Não foi possível remover seu apelido no Supabase agora.");
}

export function validPrismaOperatorRules(items: PrismaOperatorRule[]): PrismaOperatorRule[] {
  const seen = new Set<string>();
  return [...items].filter((item) => typeof item.rule === "string" && item.rule.trim().length >= 5 && !item.rule.startsWith(prismaThoughtPrefix))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || (a.id ?? 0) - (b.id ?? 0))
    .filter((item) => {
      const equivalentRule = item.rule.normalize("NFC").replace(/\s+/g, " ").trim().toLocaleLowerCase("pt-BR");
      if (seen.has(equivalentRule)) return false;
      seen.add(equivalentRule);
      return true;
    });
}

export function invalidatePrismaOperatorRulesCache(ownerId?: string): void {
  if (ownerId) operatorRulesCache.delete(ownerId); else operatorRulesCache.clear();
}

export async function cachedPrismaOperatorRules(ownerId: string, loader: () => Promise<PrismaOperatorRule[]>, now = Date.now()): Promise<PrismaOperatorRule[]> {
  if (!ownerId.trim()) {
    console.error("[Prisma Rules] owner_id do operador não está configurado; nenhuma regra foi carregada.");
    return [];
  }
  const cached = operatorRulesCache.get(ownerId);
  if (cached && cached.expiresAt > now) return cached.rules;
  try {
    const rules = validPrismaOperatorRules((await loader()).filter((item) => item.ownerId === ownerId));
    operatorRulesCache.set(ownerId, { expiresAt: now + PRISMA_OPERATOR_RULES_CACHE_TTL_MS, loadedAt: now, rules });
    operatorRulesLastErrors.delete(ownerId);
    console.info(`[Prisma Rules] ${rules.length} regras carregadas.`);
    return rules;
  } catch (error) {
    const message = error instanceof Error ? error.message : "erro desconhecido";
    operatorRulesLastErrors.set(ownerId, { at: now, message });
    console.error("[Prisma Rules] Falha ao carregar regras; mantendo o último conjunto seguro disponível:", message);
    return cached?.rules ?? [];
  }
}

export type OperatorRulesStatus = { databaseReachable: boolean; databaseRules?: number; loadedRules: number; cacheEnabled: true; cacheTtlMs: number; cacheAgeMs?: number; lastLoadAt?: string; lastErrorAt?: string; error?: string; rules: PrismaOperatorRule[] };

async function readOperatorRules(client: NonNullable<typeof supabase>, ownerId: string): Promise<PrismaOperatorRule[]> {
  const { data, error } = await client.from("prisma_operator_rules").select("*").eq("owner_id", ownerId).order("created_at", { ascending: true }).order("id", { ascending: true });
  if (error) throw new Error(error.message);
  return (data ?? []).map(row => ({
    id: row.id, ownerId: row.owner_id, rule: row.rule, createdAt: row.created_at, origin: row.channel_origin ?? undefined,
  }));
}

export async function getPrismaOperatorRulesStatus(ownerId: string, now = Date.now()): Promise<OperatorRulesStatus> {
  const cached = operatorRulesCache.get(ownerId);
  if (!supabase) {
    const rules = validPrismaOperatorRules(await withLocal((db) => (db.operatorRules ?? []).filter((item) => item.ownerId === ownerId)));
    return { databaseReachable: false, databaseRules: rules.length, loadedRules: cached?.rules.length ?? rules.length, cacheEnabled: true, cacheTtlMs: PRISMA_OPERATOR_RULES_CACHE_TTL_MS, ...(cached ? { cacheAgeMs: Math.max(0, now - cached.loadedAt), lastLoadAt: new Date(cached.loadedAt).toISOString() } : {}), error: "Supabase não está configurado; regras locais em uso.", rules: cached?.rules ?? rules };
  }
  try {
    const data = await readOperatorRules(supabase, ownerId);
    const rules = validPrismaOperatorRules(data);
    operatorRulesCache.set(ownerId, { expiresAt: now + PRISMA_OPERATOR_RULES_CACHE_TTL_MS, loadedAt: now, rules });
    operatorRulesLastErrors.delete(ownerId);
    return { databaseReachable: true, databaseRules: data.length, loadedRules: rules.length, cacheEnabled: true, cacheTtlMs: PRISMA_OPERATOR_RULES_CACHE_TTL_MS, cacheAgeMs: 0, lastLoadAt: new Date(now).toISOString(), rules };
  } catch (error) {
    const message = error instanceof Error ? error.message : "erro desconhecido";
    operatorRulesLastErrors.set(ownerId, { at: now, message });
    return { databaseReachable: false, loadedRules: cached?.rules.length ?? 0, cacheEnabled: true, cacheTtlMs: PRISMA_OPERATOR_RULES_CACHE_TTL_MS, ...(cached ? { cacheAgeMs: Math.max(0, now - cached.loadedAt), lastLoadAt: new Date(cached.loadedAt).toISOString(), rules: cached.rules } : { rules: [] }), lastErrorAt: new Date(now).toISOString(), error: `Falha na consulta de prisma_operator_rules: ${message}` };
  }
}

export async function listPrismaOperatorRules(ownerId: string): Promise<PrismaOperatorRule[]> {
  return cachedPrismaOperatorRules(ownerId, async () => {
    if (supabase) return readOperatorRules(supabase, ownerId);
    return withLocal((db) => (db.operatorRules ?? []).filter((item) => item.ownerId === ownerId));
  });
}

function normalizePrismaThought(value: string): string {
  return value.replace(/[@<>`\r\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, 128);
}

export async function getPrismaThought(ownerId: string): Promise<string | null> {
  if (supabase) {
    const { data, error } = await supabase.from("prisma_operator_rules").select("rule").eq("owner_id", ownerId).like("rule", `${prismaThoughtPrefix}%`).order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (error) { remoteFailure("ler pensamento da Prisma", error.message); return null; }
    const rule = data?.rule as string | undefined;
    return rule?.startsWith(prismaThoughtPrefix) ? rule.slice(prismaThoughtPrefix.length) || null : null;
  }
  return withLocal((db) => {
    const item = [...(db.operatorRules ?? [])].reverse().find((rule) => rule.ownerId === ownerId && rule.rule.startsWith(prismaThoughtPrefix));
    return item?.rule.slice(prismaThoughtPrefix.length) || null;
  });
}

export async function setPrismaThought(ownerId: string, value: string): Promise<string> {
  const thought = normalizePrismaThought(value);
  if (!thought) throw new Error("O pensamento precisa ter algum texto válido.");
  const encoded = `${prismaThoughtPrefix}${thought}`;
  if (supabase) {
    const { error: insertError } = await supabase.from("prisma_operator_rules").upsert({ owner_id: ownerId, rule: encoded }, { onConflict: "owner_id,rule", ignoreDuplicates: true });
    if (insertError) { remoteFailure("salvar pensamento da Prisma", insertError.message); throw new Error("Não foi possível salvar o pensamento agora."); }
    const { error: deleteError } = await supabase.from("prisma_operator_rules").delete().eq("owner_id", ownerId).like("rule", `${prismaThoughtPrefix}%`).neq("rule", encoded);
    if (deleteError) remoteFailure("remover pensamentos antigos da Prisma", deleteError.message);
    return thought;
  }
  return withLocal((db) => {
    const rules = (db.operatorRules ?? []).filter((item) => item.ownerId !== ownerId || !item.rule.startsWith(prismaThoughtPrefix));
    db.operatorRules = [...rules, { ownerId, rule: encoded, createdAt: new Date().toISOString() }];
    return thought;
  }, true);
}

export async function clearPrismaThought(ownerId: string): Promise<void> {
  if (supabase) {
    const { error } = await supabase.from("prisma_operator_rules").delete().eq("owner_id", ownerId).like("rule", `${prismaThoughtPrefix}%`);
    if (error) { remoteFailure("apagar pensamento da Prisma", error.message); throw new Error("Não foi possível apagar o pensamento agora."); }
    return;
  }
  await withLocal((db) => {
    db.operatorRules = (db.operatorRules ?? []).filter((item) => item.ownerId !== ownerId || !item.rule.startsWith(prismaThoughtPrefix));
  }, true);
}

export async function savePrismaOperatorRule(ownerId: string, rule: string, origin?: string): Promise<boolean> {
  const normalized = rule.replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length > 350) return false;
  if (supabase) {
    const { error } = await supabase.from("prisma_operator_rules").upsert({
      owner_id: ownerId, rule: normalized, ...(origin ? { channel_origin: origin } : {}),
    }, { onConflict: "owner_id,rule", ignoreDuplicates: true });
    if (error) { remoteFailure("salvar regra do operador", error.message); throw new Error("Não foi possível salvar a regra agora."); }
    invalidatePrismaOperatorRulesCache(ownerId);
    return true;
  }
  return withLocal((db) => {
    const rules = db.operatorRules ?? [];
    if (rules.some((item) => item.ownerId === ownerId && item.rule === normalized)) return false;
    db.operatorRules = [...rules, { ownerId, rule: normalized, createdAt: new Date().toISOString(), origin }];
    invalidatePrismaOperatorRulesCache(ownerId);
    return true;
  }, true);
}

export async function getPrismaState(id: string, now = new Date()): Promise<PrismaUserState> {
  if (supabase) {
    const remote = await readRemotePrismaState(id, now);
    if (!remote) return { relationship: defaultRelationship(id, now.toISOString()), temperament: defaultTemperament(id, now.toISOString()), revision: stateRevisions.get(id) ?? 0 };
    if (remote.missing) await writeRemotePrismaState(remote.state);
    return remote.state;
  }
  return localPrismaState(id, now, true);
}

export async function applyPrismaStateUpdate(id: string, baseState: PrismaUserState, update: PrismaStateUpdate, now = new Date()): Promise<boolean> {
  return withKeyedLock(stateQueues, id, async () => {
    if ((baseState.revision ?? 0) !== (stateRevisions.get(id) ?? 0)) return false;
    if (supabase) {
      const remote = await readRemotePrismaState(id, now);
      if (!remote || (baseState.revision ?? 0) !== (stateRevisions.get(id) ?? 0)) return false;
      const saved = await writeRemotePrismaState(applyValidatedStateUpdate(remote.state, update, now));
      return saved;
    }
    const current = await localPrismaState(id, now, true);
    if ((baseState.revision ?? 0) !== (stateRevisions.get(id) ?? 0)) return false;
    const next = applyValidatedStateUpdate(current, update, now);
    await withLocal((db) => { db.relationships[id] = next.relationship; db.temperaments[id] = next.temperament; }, true);
    return true;
  });
}

export function selectRecentHistory(items: HistoryItem[], id: string, channelId: string, limit: number, maxChars: number, now = new Date()): HistoryItem[] {
  const cutoff = now.getTime() - 24 * 60 * 60_000;
  const eligible = items
    .filter((item) => item.discordId === id && item.channelId === channelId && Date.parse(item.createdAt) >= cutoff)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .slice(-Math.max(0, limit));
  let remaining = Math.max(0, maxChars);
  const selected: HistoryItem[] = [];
  for (const item of [...eligible].reverse()) {
    if (remaining <= 0) break;
    const content = item.content.slice(0, remaining);
    if (!content) break;
    selected.unshift({ ...item, content });
    remaining -= content.length;
  }
  return selected;
}

export async function recentHistory(id: string, channelId: string, limit: number, maxChars: number, origin?: import("./context-origin.js").ContextOrigin): Promise<HistoryItem[]> {
  const cutoff = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
  if (supabase) {
    let query = supabase.from("prisma_messages")
      .select("id,user_id,channel_id,author_is_prisma,content,created_at")
      .eq("user_id", id).eq("channel_id", channelId).gte("created_at", cutoff);
    if (origin) query = query.eq("guild_id", origin.guildId).eq("channel_audience", origin.audience);
    const { data, error } = await query.order("created_at", { ascending: false }).order("id", { ascending: false }).limit(limit);
    if (error) { remoteFailure("ler histórico", error.message); return []; }
    return selectRecentHistory((data ?? []).map(historyFromPrismaMessage), id, channelId, limit, maxChars);
  }
  return withLocal((db) => selectRecentHistory((db.prismaMessages ?? [])
    .filter(message => !origin || (message.guildId === origin.guildId && message.channelAudience === origin.audience))
    .map((message) => ({ discordId: message.userId, channelId: message.channelId, role: message.authorIsPrisma ? "assistant" : "user", content: message.content, createdAt: message.createdAt })), id, channelId, limit, maxChars));
}

export async function clearUserHistory(id: string): Promise<void> {
  await withKeyedLock(historyQueues, id, async () => {
    let remoteError: string | null = null;
    if (supabase) {
      const { error } = await supabase.from("prisma_messages").delete().eq("user_id", id);
      if (error) { remoteFailure("apagar histórico", error.message); remoteError = error.message; }
    }
    await withLocal((db) => { db.history = db.history.filter((item) => item.discordId !== id); db.prismaMessages = (db.prismaMessages ?? []).filter((item) => item.userId !== id); }, true);
    historyRevisions.set(id, (historyRevisions.get(id) ?? 0) + 1);
    if (remoteError) throw new Error("Não foi possível apagar todo o histórico no Supabase.");
  });
}

export async function resetPrismaState(id: string, clearHistory = false): Promise<void> {
  await withKeyedLock(stateQueues, id, async () => {
    const operation = async () => {
      let remoteError: string | null = null;
      if (supabase) {
        const { error } = await supabase.rpc("reset_prisma_state", { p_discord_id: id, p_clear_history: clearHistory });
        if (error) { remoteFailure("reiniciar relação", error.message); remoteError = error.message; }
      }
      await withLocal((db) => {
        delete db.relationships[id];
        delete db.temperaments[id];
        if (clearHistory) db.history = db.history.filter((item) => item.discordId !== id);
      }, true);
      stateRevisions.set(id, (stateRevisions.get(id) ?? 0) + 1);
      if (clearHistory) historyRevisions.set(id, (historyRevisions.get(id) ?? 0) + 1);
      if (remoteError) throw new Error("Não foi possível reiniciar todos os dados no Supabase.");
    };
    if (clearHistory) await withKeyedLock(historyQueues, id, operation);
    else await operation();
  });
}

export async function addUsage(item: UsageItem): Promise<void> {
  if (supabase) {
    const { error } = await supabase.from("ai_usage").insert({ discord_id: item.discordId, model: item.model, input_tokens: item.inputTokens, output_tokens: item.outputTokens, total_tokens: item.totalTokens, estimated_cost_usd: item.estimatedCostUsd, estimated_cost_brl: item.estimatedCostBrl, created_at: item.createdAt });
    if (error) remoteFailure("salvar uso", error.message);
    return;
  }
  await withLocal((db) => { db.usage.push(item); }, true);
}

export async function monthlyCostBrl(): Promise<number> {
  const month = new Date().toISOString().slice(0, 7);
  const start = `${month}-01T00:00:00.000Z`;
  if (supabase) {
    const { data, error } = await supabase.from("ai_usage").select("estimated_cost_brl").gte("created_at", start);
    if (!error) return (data ?? []).reduce((sum, item) => sum + Number(item.estimated_cost_brl), 0);
    remoteFailure("calcular orçamento", error.message);
    return Number.POSITIVE_INFINITY;
  }
  return withLocal((db) => db.usage.filter((item) => item.createdAt.startsWith(month)).reduce((sum, item) => sum + item.estimatedCostBrl, 0));
}

async function socialEvents(id: string, interactionType: "spontaneous" | "absence"): Promise<SpontaneousEvent[] | null> {
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString();
  if (supabase) {
    const { data, error } = await supabase.from("ai_events").select("discord_id,created_at,interaction_type").eq("discord_id", id).eq("interaction_type", interactionType).gte("created_at", cutoff).order("created_at");
    if (!error) return (data ?? []).map((item) => ({ discordId: item.discord_id, createdAt: item.created_at, interactionType: item.interaction_type }));
    remoteFailure("ler eventos espontâneos", error.message);
    return null;
  }
  return withLocal((db) => db.spontaneous.filter((item) => item.discordId === id && (item.interactionType ?? "spontaneous") === interactionType && item.createdAt >= cutoff));
}

export async function spontaneousCountToday(id: string, timezone: string): Promise<number> {
  const events = await socialEvents(id, "spontaneous");
  if (!events) return Number.MAX_SAFE_INTEGER;
  const today = new Date().toLocaleDateString("en-CA", { timeZone: timezone });
  return events.filter((item) => new Date(item.createdAt).toLocaleDateString("en-CA", { timeZone: timezone }) === today).length;
}

export async function lastSpontaneousAt(id: string): Promise<number> {
  const events = await socialEvents(id, "spontaneous");
  if (!events) return Date.now();
  const item = events.at(-1);
  return item ? Date.parse(item.createdAt) : 0;
}

async function addSocialEvent(id: string, interactionType: "spontaneous" | "absence"): Promise<void> {
  const createdAt = new Date().toISOString();
  if (supabase) {
    const { error } = await supabase.from("ai_events").insert({ discord_id: id, interaction_type: interactionType, created_at: createdAt });
    if (error) {
      remoteFailure("salvar evento espontâneo", error.message);
      throw new Error("Não foi possível registrar a iniciativa.", { cause: error });
    }
    return;
  }
  await withLocal((db) => { db.spontaneous.push({ discordId: id, createdAt, interactionType }); }, true);
}

export async function addSpontaneous(id: string): Promise<void> { await addSocialEvent(id, "spontaneous"); }
export async function addAbsenceOutreach(id: string): Promise<void> { await addSocialEvent(id, "absence"); }
export async function lastAbsenceOutreachAt(id: string): Promise<number> {
  const events = await socialEvents(id, "absence");
  if (!events) return Date.now();
  return events.at(-1) ? Date.parse(events.at(-1)!.createdAt) : 0;
}

function consolidateLocalSummaries(db: Database, dailyCutoff: string, weeklyCutoff: string, monthlyCutoff: string, updatedAt: string): void {
  const daily = db.dailySummaries ?? [];
  const periods = db.periodSummaries ?? [];
  const summaries = new Map(periods.map((item) => [JSON.stringify([item.userId, item.periodType, item.periodStart]), item]));
  const append = (userId: string, type: PrismaPeriodSummary["periodType"], date: string, summary: string) => {
    const start = new Date(`${date}T00:00:00.000Z`);
    if (type === "weekly") start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
    else start.setUTCDate(1);
    const periodStart = start.toISOString().slice(0, 10);
    const end = new Date(start);
    if (type === "weekly") end.setUTCDate(end.getUTCDate() + 6);
    else end.setUTCMonth(end.getUTCMonth() + 1, 0);
    const key = JSON.stringify([userId, type, periodStart]);
    const item = summaries.get(key) ?? { userId, periodType: type, periodStart, periodEnd: end.toISOString().slice(0, 10), summary: "" };
    const entry = `${date}: ${summary}`;
    item.summary = (item.summary ? `${item.summary}\n${entry}` : entry).slice(0, type === "weekly" ? 4_000 : 8_000);
    item.updatedAt = updatedAt;
    summaries.set(key, item);
  };

  for (const item of daily.filter((item) => item.summaryDate < dailyCutoff).sort((a, b) => a.summaryDate.localeCompare(b.summaryDate))) {
    append(item.userId, "weekly", item.summaryDate, item.summary);
  }
  for (const [key, item] of [...summaries].sort(([, a], [, b]) => a.periodStart.localeCompare(b.periodStart))) {
    if (item.periodType !== "weekly" || item.periodEnd >= weeklyCutoff) continue;
    append(item.userId, "monthly", item.periodStart, item.summary);
    summaries.delete(key);
  }
  db.dailySummaries = daily.filter((item) => item.summaryDate >= dailyCutoff);
  db.periodSummaries = [...summaries.values()].filter((item) => item.periodType !== "monthly" || item.periodEnd >= monthlyCutoff);
}

export async function cleanupExpired(): Promise<void> {
  await decaySelfLearnings();
  const historyCutoff = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
  const socialEventCutoff = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString();
  const usageCutoff = new Date(Date.now() - 90 * 24 * 60 * 60_000).toISOString();
  const now = new Date();
  const today = new Date(`${dateInTimezone(now.toISOString(), config.prismaAi.timezone)}T00:00:00.000Z`);
  const cutoff = (days: number) => new Date(today.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  const dailyCutoff = cutoff(7);
  const weeklyCutoff = cutoff(90);
  const monthlyCutoff = cutoff(365);
  const forgottenCutoff = new Date(Date.now() - 180 * 24 * 60 * 60_000).toISOString();
  const supersededCutoff = new Date(Date.now() - 365 * 24 * 60 * 60_000).toISOString();
  if (supabase) {
    const { error: consolidationError } = await supabase.rpc("consolidate_prisma_summaries", { p_daily_before: dailyCutoff, p_weekly_before: weeklyCutoff });
    if (consolidationError) remoteFailure("consolidar resumos", consolidationError.message);
    const results = await Promise.all([
      supabase.from("prisma_messages").delete().lt("created_at", historyCutoff),
      supabase.from("ai_events").delete().lt("created_at", socialEventCutoff),
      supabase.from("ai_usage").delete().lt("created_at", usageCutoff),
      supabase.from("prisma_period_summaries").delete().eq("period_type", "monthly").lt("period_end", monthlyCutoff),
      supabase.from("prisma_memories").update({ status: "forgotten", updated_at: new Date().toISOString() }).eq("status", "active").not("valid_until", "is", null).lte("valid_until", new Date().toISOString()),
      supabase.from("prisma_memories").delete().eq("status", "forgotten").lt("updated_at", forgottenCutoff),
      supabase.from("prisma_memories").delete().eq("status", "superseded").lt("updated_at", supersededCutoff),
    ]);
    for (const { error } of results) if (error) remoteFailure("limpeza automática", error.message);
    return;
  }
  await withLocal((db) => {
    db.prismaMessages = (db.prismaMessages ?? []).filter((item) => item.createdAt >= historyCutoff);
    db.history = db.history.filter((item) => item.createdAt >= historyCutoff);
    db.spontaneous = db.spontaneous.filter((item) => item.createdAt >= socialEventCutoff);
    db.usage = db.usage.filter((item) => item.createdAt >= usageCutoff);
    consolidateLocalSummaries(db, dailyCutoff, weeklyCutoff, monthlyCutoff, now.toISOString());
    for (const memory of db.memories ?? []) if ((memory.status ?? "active") === "active" && memory.validUntil && Date.parse(memory.validUntil) <= Date.now()) { memory.status = "forgotten"; memory.lastSeenAt = new Date().toISOString(); }
    db.memories = (db.memories ?? []).filter((memory) => {
      if (memory.status === "forgotten") { const seen = Date.parse(memory.lastSeenAt ?? memory.lastConfirmedAt ?? ""); return !Number.isFinite(seen) || seen >= Date.parse(forgottenCutoff); }
      if (memory.status === "superseded") { const seen = Date.parse(memory.validUntil ?? memory.lastSeenAt ?? ""); return !Number.isFinite(seen) || seen >= Date.parse(supersededCutoff); }
      return true;
    });
  }, true);
}

export async function claimBirthdayGreetings(date: string, dayMonth: string): Promise<string[]> {
  if (!supabase) return withLocal((db) => {
    const claimed = Object.entries(db.settings).filter(([id, settings]) => settings.publicBirthday && settings.birthday === dayMonth
      && !db.spontaneous.some((event) => event.discordId === id && event.interactionType === "birthday" && event.createdAt.startsWith(date)));
    for (const [id] of claimed) db.spontaneous.push({ discordId: id, interactionType: "birthday", createdAt: `${date}T12:00:00.000Z` });
    return claimed.map(([id]) => id);
  }, true);
  const { data, error } = await supabase.from("user_settings").select("discord_id").eq("public_birthday", true).eq("birthday", dayMonth).or(`birthday_greeted_on.is.null,birthday_greeted_on.neq.${date}`);
  if (error) { remoteFailure("listar anivers?rios", error.message); return []; }
  const claimed: string[] = [];
  for (const row of data ?? []) {
    const { data: updated, error: claimError } = await supabase.from("user_settings")
      .update({ birthday_greeted_on: date }).eq("discord_id", row.discord_id).eq("birthday", dayMonth).eq("public_birthday", true)
      .or(`birthday_greeted_on.is.null,birthday_greeted_on.neq.${date}`).select("discord_id");
    if (claimError) remoteFailure("reservar sauda??o de anivers?rio", claimError.message);
    if (updated?.length) claimed.push(row.discord_id);
  }
  return claimed;
}
