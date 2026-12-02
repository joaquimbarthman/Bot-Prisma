import type { GuildMember } from "discord.js";
import { config } from "../../config.js";

export type AccessLevel = "none" | "member";

export function accessLevel(member: GuildMember): AccessLevel {
  return config.privilegedRoleIds.some((roleId) => member.roles.cache.has(roleId)) ? "member" : "none";
}

export function isPrismaWeekend(now = new Date(), timezone = config.prismaAi.timezone): boolean {
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short" }).format(now);
  return weekday === "Sat" || weekday === "Sun";
}

export function canChatWithPrisma(member: GuildMember, now = new Date(), everyone?: boolean): boolean {
  return accessLevel(member) !== "none" || (everyone ?? isPrismaWeekend(now));
}

export function pronounFromRoles(roleNames: Iterable<string>): string | undefined {
  const pronouns = new Set([...roleNames].map((name) => name.trim().toLowerCase())
    .filter((name) => name === "ele" || name === "ela" || name === "elu"));
  return pronouns.size === 1 ? pronouns.values().next().value : undefined;
}
