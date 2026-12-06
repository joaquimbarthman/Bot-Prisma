import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "../../config.js";

let accessWrite = Promise.resolve();
const conversationQueues = new Map<string, Promise<unknown>>();

export async function withPrismaConversation<T>(userId: string, operation: () => Promise<T>): Promise<T> {
  const next = (conversationQueues.get(userId) ?? Promise.resolve()).catch(() => undefined).then(operation);
  conversationQueues.set(userId, next);
  try {
    return await next;
  } finally {
    if (conversationQueues.get(userId) === next) conversationQueues.delete(userId);
  }
}

export async function readGuildChannelBlocks(guildId: string): Promise<Set<string>> {
  try {
    const value: unknown = JSON.parse(await readFile(guildChannelFile(guildId), "utf8"));
    if (!Array.isArray(value) || !value.every(id => typeof id === "string" && /^\d+$/.test(id))) {
      throw new Error("Configuração de canais da Prisma inválida.");
    }
    return new Set(value);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw error;
  }
}

function guildChannelFile(guildId: string): string {
  return path.resolve(config.dataDir, "prisma-channels", `${guildId}.json`);
}

export function writeGuildChannelBlocks(guildId: string, blocks: ReadonlySet<string>): Promise<void> {
  return writeConfig(guildChannelFile(guildId), [...blocks]);
}

function guildAccessFile(guildId: string): string {
  return path.resolve(config.dataDir, "prisma-access", `${guildId}.json`);
}

export async function getGuildConversationAccess(guildId: string): Promise<boolean | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(guildAccessFile(guildId), "utf8"));
    return typeof value === "boolean" ? value : false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function setGuildConversationAccess(guildId: string, enabled: boolean): Promise<void> {
  return writeConfig(guildAccessFile(guildId), enabled);
}

type UserRestriction = { level: 1 | 2; until: number } | { level: "manual" };
const shortRestrictionMs = 10 * 60_000;
const longRestrictionMs = 24 * 60 * 60_000;

function userRestrictionFile(guildId: string, userId: string): string {
  return path.resolve(config.dataDir, "prisma-restricted-users", guildId, `${userId}.json`);
}

async function readUserRestriction(guildId: string, userId: string): Promise<UserRestriction | undefined> {
  try {
    return JSON.parse(await readFile(userRestrictionFile(guildId, userId), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function isPrismaUserRestricted(guildId: string, userId: string): Promise<boolean> {
  const restriction = await readUserRestriction(guildId, userId);
  return !!restriction && (restriction.level === "manual" || restriction.until > Date.now());
}

export function recordPrismaAbuse(guildId: string, userId: string, severe: boolean): Promise<1 | 2 | undefined> {
  return withPrismaConversation(`restriction:${guildId}:${userId}`, async () => {
    const previous = await readUserRestriction(guildId, userId);
    const now = Date.now();
    if (previous && (previous.level === "manual" || previous.until > now)) return;
    const level = severe || (previous && now - previous.until < longRestrictionMs) ? 2 : 1;
    await writeConfig(userRestrictionFile(guildId, userId), { level, until: now + (level === 1 ? shortRestrictionMs : longRestrictionMs) });
    return level;
  });
}

export function setPrismaUserRestriction(guildId: string, userId: string, restricted: boolean): Promise<void> {
  return withPrismaConversation(`restriction:${guildId}:${userId}`, async () => {
    const file = userRestrictionFile(guildId, userId);
    if (restricted) {
      await writeConfig(file, { level: "manual" });
    } else {
      await unlink(file).catch(error => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      });
    }
  });
}

function writeConfig(target: string, value: unknown): Promise<void> {
  const write = accessWrite.then(async () => {
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(`${target}.tmp`, JSON.stringify(value), "utf8");
    await rename(`${target}.tmp`, target);
  });
  accessWrite = write.catch(() => undefined);
  return write;
}

