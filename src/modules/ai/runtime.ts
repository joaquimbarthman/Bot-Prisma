import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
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
  const target = guildAccessFile(guildId);
  const write = accessWrite.then(async () => {
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(`${target}.tmp`, JSON.stringify(enabled), "utf8");
    await rename(`${target}.tmp`, target);
  });
  accessWrite = write.catch(() => undefined);
  return write;
}

