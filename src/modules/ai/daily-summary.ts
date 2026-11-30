import { config } from "../../config.js";
import { createHash } from "node:crypto";
import type { Client } from "discord.js";
import { memoryCandidates } from "./learning.js";
import { canonicalSelfLearningKey, claimDailySummary, completedDailyMessageBatches, failDailySummary, getSettings, reinforceSelfLearning, saveDailySummaryAndDeleteMessages, type PrismaDailyBatch } from "./store.js";
import { topicTokens } from "./topic-context.js";
import { generateDailyConversationChunkSummary, generateDailyConversationSummary } from "./provider.js";
import type { DailyReflectionResult } from "./provider.js";
import { ConversationAccess, PrismaChannelUnavailable } from "./conversation-access.js";
import { learningOriginPrefix, originPrefix, type ContextOrigin } from "./context-origin.js";
import { withPrismaConversation } from "./runtime.js";

let running = false;
let lastScheduledDate: string | null = null;

export function dailySummaryScheduleParts(now = new Date(), timezone = "America/Sao_Paulo"): { date: string; hour: string; minute: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  return { date: `${value("year")}-${value("month")}-${value("day")}`, hour: value("hour"), minute: value("minute") };
}

export function shouldRunDailySummary(now = new Date(), timezone = "America/Sao_Paulo"): boolean {
  const local = dailySummaryScheduleParts(now, timezone);
  if (local.hour !== "00" || local.minute !== "00" || lastScheduledDate === local.date) return false;
  lastScheduledDate = local.date;
  return true;
}

export function resetDailySummaryScheduleForTests(): void {
  lastScheduledDate = null;
}

type DailyLearning = DailyReflectionResult["learnings"][number];

export async function persistDailySummaryResults(
  batch: PrismaDailyBatch,
  summary: string,
  learnings: DailyLearning[],
  persistLearning = reinforceSelfLearning,
  completeSummary = saveDailySummaryAndDeleteMessages,
): Promise<boolean> {
  for (const learning of learnings) {
    if (!await persistLearning(learning, { userId: batch.userId, observedDate: batch.summaryDate })) return false;
  }
  return completeSummary(batch, summary);
}

export function buildDailySummary(batch: PrismaDailyBatch): string | null {
  const userMessages = batch.messages.filter((message) => !message.authorIsPrisma);
  if (!userMessages.length) return null;
  const safeMessages = userMessages.filter((message) => !/https?:\/\/|<@!?\d+>|\b(?:senha|token|cpf|telefone|e-?mail|endere[cç]o)\b/i.test(message.content));
  if (!safeMessages.length) return "Hoje conversei com outras pessoas, mas não preservei detalhes porque o conteúdo do dia era sensível.";

  const memories = safeMessages.flatMap((message) => memoryCandidates(batch.userId, message.content, message.messageId));
  const uniqueMemories = [...new Map(memories.map((memory) => [memory.memoryKey ?? memory.content, memory])).values()].slice(0, 6);
  const highlights = [...new Map(safeMessages.flatMap((message) => {
    const content = message.content.replace(/\s+/g, " ").trim().replace(/[.!?]+$/, "");
    const tokens = topicTokens(content);
    if (content.length < 12 || content.length > 240 || tokens.size < 2) return [];
    return [[content.toLocaleLowerCase("pt-BR"), { content, score: Math.min(tokens.size, 10) + (content.length >= 30 ? 2 : 0) }]] as const;
  })).values()]
    .sort((left, right) => right.score - left.score)
    .slice(0, 4)
    .map((item) => item.content);

  const parts = ["Hoje conversei com outras pessoas."];
  if (highlights.length) parts.push(`Entre os principais momentos, eu disse: ${highlights.map((item) => `“${item}”`).join("; ")}.`);
  if (uniqueMemories.length) parts.push(`Também registrei estes fatos sobre mim: ${uniqueMemories.map((memory) => memory.content
    .replace(/^Não gosta de\s+/i, "eu não gosto de ")
    .replace(/^Gosta de\s+/i, "eu gosto de ")
    .replace(/^Prefere\s+/i, "eu prefiro ")
    .replace(/^Adora\s+/i, "eu adoro ")
    .replace(/\.$/, "")).join("; ")}.`);
  if (!highlights.length && !uniqueMemories.length) parts.push("Foi uma conversa breve, sem acontecimentos específicos que valesse a pena guardar.");
  return parts.join(" ").slice(0, 1_200);
}

export function dailySummaryTranscript(batch: PrismaDailyBatch): string {
  return batch.messages
    .filter((message) => !/https?:\/\/|<@!?\d+>|\b(?:senha|token|cpf|telefone|e-?mail|endere[cç]o)\b/i.test(message.content))
    .slice(-80)
    .map((message) => `${message.authorIsPrisma ? "PRISMA" : "PESSOA"}: ${message.content.replace(/\s+/g, " ").slice(0, 500)}`)
    .join("\n")
    .slice(-12_000);
}

export function dailySummaryTranscriptChunks(batch: PrismaDailyBatch, maximumCharacters = 8_000): string[] {
  const lines = batch.messages
    .filter((message) => !/https?:\/\/|<@!?\d+>|\b(?:senha|token|cpf|telefone|e-?mail|endere[cç]o)\b/i.test(message.content))
    .map((message) => `${message.authorIsPrisma ? "PRISMA" : "PESSOA"}: ${message.content.replace(/\s+/g, " ").slice(0, 500)}`);
  const chunks: string[] = [];
  let current = "";
  for (const line of lines) {
    if (current && current.length + line.length + 1 > maximumCharacters) { chunks.push(current); current = ""; }
    current = `${current}${current ? "\n" : ""}${line}`;
  }
  if (current) chunks.push(current);
  return chunks;
}

function textBlocks(items: string[], maximumCharacters = 8_000): string[] {
  const blocks: string[] = [];
  let current = "";
  for (const item of items) {
    const line = item.slice(0, maximumCharacters);
    if (current && current.length + line.length + 1 > maximumCharacters) { blocks.push(current); current = ""; }
    current = `${current}${current ? "\n" : ""}${line}`;
  }
  if (current) blocks.push(current);
  return blocks;
}

async function condenseDailyPartials(userId: string, summaryDate: string, partials: string[], access: ConversationAccess): Promise<string[]> {
  let current = partials;
  while (current.length > 1 && current.join("\n").length > 10_000) {
    const blocks = textBlocks(current);
    const next: string[] = [];
    for (const block of blocks) {
      await access.check();
      const summary = await generateDailyConversationChunkSummary(userId, summaryDate, block, access);
      if (summary) next.push(summary);
    }
    if (!next.length || next.length >= current.length) break;
    current = next;
  }
  return current;
}

export function groupDailyChannels(batch: PrismaDailyBatch): Array<{ origin: ContextOrigin; batch: PrismaDailyBatch }> {
  const regions = new Map<string, { origin: ContextOrigin; batch: PrismaDailyBatch }>();
  for (const message of batch.messages) {
    if (!message.channelAudience) continue;
    const origin = { guildId: message.guildId, channelId: message.channelId, audience: message.channelAudience };
    const key = originPrefix(origin);
    const group: { origin: ContextOrigin; batch: PrismaDailyBatch } = regions.get(key) ?? { origin, batch: { ...batch, messages: [] } };
    group.batch.messages.push(message);
    regions.set(key, group);
  }
  return [...regions.values()];
}

async function reflectOnChannel(batch: PrismaDailyBatch, access: ConversationAccess): Promise<DailyReflectionResult | null> {
  const fallback = buildDailySummary(batch);
  if (!fallback) return null;
  const chunks = dailySummaryTranscriptChunks(batch);
  const partials: string[] = [];
  if (chunks.length > 1) {
    for (const chunk of chunks) {
      await access.check();
      const partial = await generateDailyConversationChunkSummary(batch.userId, batch.summaryDate, chunk, access);
      if (partial) partials.push(partial);
    }
  }
  const condensed = partials.length ? await condenseDailyPartials(batch.userId, batch.summaryDate, partials, access) : [];
  const transcript = condensed.length
    ? `EXEMPLOS DE FALAS:\n${dailySummaryTranscript(batch).slice(-4_000)}\n\nRESUMOS DOS BLOCOS:\n${condensed.join("\n").slice(0, 7_900)}`
    : dailySummaryTranscript(batch);
  await access.check();
  const reflection = transcript ? await generateDailyConversationSummary(batch.userId, batch.summaryDate, transcript, access) : null;
  await access.check();
  return reflection ?? { summary: fallback, learnings: [] };
}

export async function summarizeCompletedConversationDays(client: Client, includeCurrentDay = false): Promise<number> {
  if (running) return 0;
  running = true;
  try {
    const batches = await completedDailyMessageBatches(config.prismaAi.timezone, new Date(), includeCurrentDay);
    let completed = 0;
    for (const batch of batches) {
      const groups = groupDailyChannels(batch);
      if (!groups.length || !(await getSettings(batch.userId)).memoryEnabled || !await claimDailySummary(batch)) continue;
      const leases: ConversationAccess[] = [];
      try {
        const results: Array<{ batch: PrismaDailyBatch; reflection: DailyReflectionResult; access: ConversationAccess; origin: ContextOrigin }> = [];
        for (const group of groups) {
          if (!(await getSettings(batch.userId)).memoryEnabled) break;
          const guild = client.guilds.cache.get(group.origin.guildId);
          if (!guild) continue;
          const channel = guild.channels.cache.get(group.origin.channelId) ?? await guild.channels.fetch(group.origin.channelId).catch(() => null);
          const member = guild.members.cache.get(batch.userId) ?? await guild.members.fetch(batch.userId).catch(() => null);
          if (!channel || !member) continue;
          const access = new ConversationAccess(channel, member);
          leases.push(access);
          if (!await access.start() || access.audience !== group.origin.audience) continue;
          try {
            const reflection = await reflectOnChannel(group.batch, access);
            if (reflection) results.push({ ...group, reflection, access });
          } catch (error) {
            if (!(error instanceof PrismaChannelUnavailable)) throw error;
          }
        }
        const saved = await withPrismaConversation(batch.userId, async () => {
          if (!(await getSettings(batch.userId)).memoryEnabled) return false;
          const included: typeof results = [];
          for (const result of results) {
            try { await result.access.check(); } catch (error) {
              if (error instanceof PrismaChannelUnavailable) continue;
              throw error;
            }
            for (const learning of result.reflection.learnings) {
              await result.access.check();
              const id = createHash("sha256").update(canonicalSelfLearningKey(learning)).digest("hex").slice(0, 24);
              if (!await reinforceSelfLearning({ ...learning, learningKey: learningOriginPrefix(result.origin) + id }, {
                userId: batch.userId, observedDate: batch.summaryDate,
              })) return false;
            }
            included.push(result);
          }
          if (!included.length) return false;
          for (const result of included) await result.access.check();
          // O diário pessoal reúne resumos prontos. O histórico bruto foi processado canal a canal.
          return saveDailySummaryAndDeleteMessages({ ...batch, messages: included.flatMap(result => result.batch.messages) },
            included.map(result => result.reflection.summary).join(" ").slice(0, 1200));
        });
        if (saved) completed += 1;
        else await failDailySummary(batch, "Sem contexto autorizado ou falha ao salvar o resumo.");
      } catch (error) {
        await failDailySummary(batch, error instanceof Error ? error.message : "Falha inesperada ao resumir o dia.");
      } finally {
        for (const lease of leases) lease.dispose();
      }
    }
    if (completed) console.log(`[PRISMA-MEMÓRIA] ${completed} dia(s) resumido(s); mensagens detalhadas removidas.`);
    return completed;
  } finally {
    running = false;
  }
}
