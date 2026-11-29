import { AttachmentBuilder, ComponentType, SeparatorSpacingSize, type APIContainerComponent, type Client, type Collection, type Guild, type GuildMember, type Message, type Snowflake, type VoiceState } from "discord.js";
import { config } from "../../config.js";
import { calculateLevel, calculateXpAward, getTotalXpRequired } from "./progression.js";
import { clearLevelBenefitPermissions, syncLevelBenefitPermissions } from "./permissions.js";
import { generateHackCard, generateLevelUpCard, generateRankCard, generateTop10Card } from "./card.js";
import { activateAnti, addBlacklist, awardXp, getAllMemberLevels, getBlacklist, getLeaderboard, getMemberLevel, getRankPosition, getRewards, getSettings, hackXp, removeBlacklist, removeMemberLevel, removeReward, setCurrentRewardRole, setReward, type LevelReward } from "./store.js";

const chatCooldowns = new Map<string, number>();
const voiceEligibleSince = new Map<string, number>();
const voiceGuildsProcessing = new Set<string>();
const pendingPrismaReplyBonuses = new Map<string, number>();
const levelReplayGuilds = new Set<string>();
const cache = new Map<string, { expiresAt: number; settings: Awaited<ReturnType<typeof getSettings>>; chat: Awaited<ReturnType<typeof getBlacklist>>; voice: Awaited<ReturnType<typeof getBlacklist>> }>();
const CACHE_MS = 60_000;
const LEVEL_REPLAY_INTERVAL_MS = 10 * 60_000;
const rewardCopy: Record<number, [string, string, string]> = {
  1: ["🪨", "Toda jornada começa com um pequeno fragmento", "Jornada iniciada"],
  10: ["🧊", "Aos poucos, o brilho começa a surgir", "Estágio alcançado"],
  20: ["🌙", "Uma nova energia começa a despertar", "Evolução conquistada"],
  35: ["💧", "Sua presença já começa a deixar marcas", "Marco conquistado"],
  50: ["🍀", "Metade da jornada, o brilho só aumenta", "Grande conquista"],
  60: ["❄️", "Quanto mais alto, mais raro se torna", "Nova ascensão"],
  75: ["🪻", "Poucos chegam tão longe em sua jornada", "Raro marco"],
  90: ["💎", "O topo já pode ser visto daqui", "Quase lendário"],
  100: ["🫧", "O brilho finalmente alcançou sua forma máxima", "Evolução máxima"],
};

function rewardWithCorrectedCopy(reward: LevelReward): LevelReward {
  const copy = rewardCopy[reward.level];
  return copy ? { ...reward, emoji: copy[0], title: copy[1], shortMessage: copy[2] } : reward;
}

async function guildConfig(guildId: string) { const found = cache.get(guildId); if (found && found.expiresAt > Date.now()) return found; const [settings, chat, voice] = await Promise.all([getSettings(guildId), getBlacklist(guildId, "chat"), getBlacklist(guildId, "voice")]); const value = { expiresAt: Date.now() + CACHE_MS, settings, chat, voice }; cache.set(guildId, value); return value; }
function invalidate(guildId: string): void { cache.delete(guildId); }
function blacklisted(entries: Awaited<ReturnType<typeof getBlacklist>>, channelId: string, member: GuildMember): boolean { return entries.some((entry) => entry.targetType === "channel" ? entry.targetId === channelId : member.roles.cache.has(entry.targetId)); }
function xpAmount(member: GuildMember, sourceXp: number, settings: Awaited<ReturnType<typeof getSettings>>): number {
  const isBooster = !!settings.boosterRoleId && member.roles.cache.has(settings.boosterRoleId);
  return calculateXpAward(settings.globalMultiplier, sourceXp, isBooster ? settings.boosterMultiplier : 0);
}

export function markPrismaReplyBonusEligible(messageId: string, expiresAt = Date.now() + 5 * 60_000): void {
  const now = Date.now();
  for (const [id, expiry] of pendingPrismaReplyBonuses) if (expiry < now) pendingPrismaReplyBonuses.delete(id);
  pendingPrismaReplyBonuses.set(messageId, expiresAt);
}

export function consumePrismaReplyBonusEligibility(messageId: string, now = Date.now()): boolean {
  const expiresAt = pendingPrismaReplyBonuses.get(messageId);
  pendingPrismaReplyBonuses.delete(messageId);
  return expiresAt !== undefined && expiresAt >= now;
}

function panelDate(date = new Date()): string {
  const parts = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  return `${value("day")}/${value("month")}/${value("year")} • ${value("hour")}:${value("minute")}`;
}

async function syncReward(member: GuildMember, rewards: LevelReward[], level: number): Promise<LevelReward | null> {
  const deserved = [...rewards].filter((item) => item.level <= level).sort((a, b) => b.level - a.level)[0] ?? null;
  const rewardRoleIds = new Set(rewards.map((item) => item.roleId));
  const obsolete = member.roles.cache.filter((role) => rewardRoleIds.has(role.id) && role.id !== deserved?.roleId);
  if (obsolete.size) await member.roles.remove(obsolete, "Sincronizacao de cargo de evolucao");
  if (deserved && !member.roles.cache.has(deserved.roleId)) await member.roles.add(deserved.roleId, `Marco de evolucao nivel ${deserved.level}`);
  await setCurrentRewardRole(member.guild.id, member.id, deserved?.roleId ?? null);
  return deserved;
}

function levelUpLayout(member: GuildMember, reward: LevelReward): APIContainerComponent {
  const role = member.guild.roles.cache.get(reward.roleId);
  const avatarUrl = member.displayAvatarURL({ size: 256, forceStatic: true });
  return {
    type: ComponentType.Container,
    accent_color: role?.color || 0x7c5cff,
    components: [
      {
        type: ComponentType.Section,
        components: [{
          type: ComponentType.TextDisplay,
          content: `## ${levelUpAnnouncement(member)}\n${reward.emoji}・${reward.title}\n\n> ${reward.shortMessage}・<@&${reward.roleId}>`,
        }],
        accessory: {
          type: ComponentType.Thumbnail,
          media: { url: avatarUrl },
          description: "Avatar do membro",
        },
      },
      { type: ComponentType.Separator, divider: true, spacing: SeparatorSpacingSize.Small },
      { type: ComponentType.TextDisplay, content: `-# Prismoria • Sistema de Evolução • ${panelDate()}` },
    ],
  };
}

function levelUpAnnouncement(member: GuildMember): string {
  return `<@${member.id}> subiu de nível!`;
}

function levelUpMessageComponents(member: GuildMember, reward: LevelReward) {
  return [levelUpLayout(member, reward)];
}

async function announce(member: GuildMember, reward: LevelReward, channelId: string): Promise<void> {
  reward = rewardWithCorrectedCopy(reward);
  const channel = await member.guild.channels.fetch(channelId).catch(() => null);
  if (!channel?.isTextBased() || channel.isDMBased()) return;
  try {
    const card = await generateLevelUpCard(member, reward);
    await channel.send({
      content: levelUpAnnouncement(member),
      files: [new AttachmentBuilder(card, { name: `nivel-${reward.level}-${member.id}.png` })],
      allowedMentions: { parse: [], users: [member.id] },
    });
  } catch (error) {
    console.error(`[LEVELING] Falha ao gerar card de nível para ${member.id}:`, error);
    await channel.send({ components: levelUpMessageComponents(member, reward), flags: ["IsComponentsV2"], allowedMentions: { parse: [], users: [member.id] } });
  }
}

function waitForNextLevelReplay(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, LEVEL_REPLAY_INTERVAL_MS));
}

async function replayExistingLevels(guild: Guild, channelId: string): Promise<number> {
  if (levelReplayGuilds.has(guild.id)) return -1;
  levelReplayGuilds.add(guild.id);
  try {
    const [records, rewards, fetchedMembers] = await Promise.all([
      getAllMemberLevels(guild.id),
      getRewards(guild.id),
      guild.members.fetch(),
    ]);
    const orderedRewards = [...rewards].sort((a, b) => a.level - b.level);
    const queue = records
      .filter((record) => record.level >= 1)
      .flatMap((record) => {
        const member = fetchedMembers.get(record.userId);
        const reward = [...orderedRewards].reverse().find((item) => item.level <= record.level);
        return member && !member.user.bot && reward ? [{ member, reward, level: record.level, createdAt: record.createdAt }] : [];
      })
      .sort((a, b) => a.level - b.level || a.reward.level - b.reward.level || a.createdAt.localeCompare(b.createdAt) || a.member.id.localeCompare(b.member.id));

    for (const [index, entry] of queue.entries()) {
      await announce(entry.member, entry.reward, channelId);
      if (index < queue.length - 1) await waitForNextLevelReplay();
    }
    return queue.length;
  } finally {
    levelReplayGuilds.delete(guild.id);
  }
}

export function removeLevelRewardEmoji(currentName: string, rewards: LevelReward[]): string {
  const suffixes = rewards
    .map((reward) => reward.emoji.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return suffixes.length
    ? currentName.replace(new RegExp(`\\s*・(?:${suffixes.join("|")})$`, "u"), "").trimEnd()
    : currentName.trimEnd();
}

async function removeExistingLevelEmoji(member: GuildMember, rewards: LevelReward[]): Promise<boolean> {
  if (!member.nickname || !member.manageable) return false;
  const nickname = removeLevelRewardEmoji(member.nickname, rewards);
  if (!nickname || nickname === member.nickname) return false;
  return member.setNickname(nickname, "Remocao definitiva do emoji de level do apelido").then(() => true).catch((error) => {
    console.error(`[LEVELING] Falha ao remover o emoji de level do apelido de ${member.id}:`, error);
    return false;
  });
}

async function processLevelChange(member: GuildMember, oldLevel: number, newLevel: number, announcementChannelId: string): Promise<void> {
  if (newLevel <= oldLevel) return;
  const rewards = await getRewards(member.guild.id);
  const unlocked = rewards.filter((item) => item.level > oldLevel && item.level <= newLevel).sort((a, b) => b.level - a.level)[0];
  await syncReward(member, rewards, newLevel);
  if (unlocked) await announce(member, unlocked, announcementChannelId);
}

export async function handleLevelingMessage(message: Message): Promise<boolean> {
  if (!message.inGuild() || message.author.bot || !message.member) return false;
  if (await handlePrefixCommand(message)) return true;
  const { settings, chat } = await guildConfig(message.guildId);
  if (!settings.enabled || blacklisted(chat, message.channelId, message.member)) return false;
  const key = `${message.guildId}:${message.author.id}`; const now = Date.now(); const memoryLast = chatCooldowns.get(key) ?? 0;
  if (now - memoryLast < settings.chatCooldownSeconds * 1000) return false;
  const existing = await getMemberLevel(message.guildId, message.author.id); const storedLast = existing?.lastChatXpAt ? Date.parse(existing.lastChatXpAt) : 0;
  if (now - storedLast < settings.chatCooldownSeconds * 1000) { chatCooldowns.set(key, storedLast); return false; }
  const amount = xpAmount(message.member, settings.chatMultiplier, settings); if (!amount) return false;
  chatCooldowns.set(key, now);
  const result = await awardXp(message.guildId, message.author.id, amount, "chat", settings.maxLevel);
  markPrismaReplyBonusEligible(message.id);
  await processLevelChange(message.member, result.before.level, result.after.level, settings.announcementChannelId);
  return false;
}

export async function awardPrismaReplyBonus(message: Message): Promise<boolean> {
  if (!message.inGuild() || !message.member || !consumePrismaReplyBonusEligibility(message.id)) return false;
  const settings = await getSettings(message.guildId);
  if (!settings.enabled || settings.prismaReplyBonus <= 0) return false;
  const result = await awardXp(message.guildId, message.author.id, settings.prismaReplyBonus, "chat", settings.maxLevel);
  await processLevelChange(message.member, result.before.level, result.after.level, settings.announcementChannelId);
  return true;
}

export async function awardBumpXp(member: GuildMember, amount: number): Promise<void> {
  const settings = await getSettings(member.guild.id);
  const result = await awardXp(member.guild.id, member.id, amount, "chat", settings.maxLevel);
  await processLevelChange(member, result.before.level, result.after.level, settings.announcementChannelId)
    .catch((error) => console.error(`[LEVELING] XP do bump entregue, mas houve uma falha ao processar a subida de nível de ${member.id}:`, error));
}

async function processVoiceGuild(guild: Guild): Promise<void> {
  if (voiceGuildsProcessing.has(guild.id)) return;
  voiceGuildsProcessing.add(guild.id);
  try {
    const { settings, voice } = await guildConfig(guild.id);
    const eligible = new Map<string, GuildMember>();
    if (settings.enabled) {
      for (const channel of guild.channels.cache.filter((item) => item.isVoiceBased()).values()) {
        if (!channel.isVoiceBased() || channel.id === guild.afkChannelId) continue;
        const humans = channel.members.filter((member) => !member.user.bot);
        for (const member of humans.values()) {
          if (!blacklisted(voice, channel.id, member)) eligible.set(`${guild.id}:${member.id}`, member);
        }
      }
    }

    for (const key of voiceEligibleSince.keys()) {
      if (key.startsWith(`${guild.id}:`) && !eligible.has(key)) voiceEligibleSince.delete(key);
    }

    const now = Date.now();
    const requiredMs = settings.voiceCooldownSeconds * 1000;
    for (const [key, member] of eligible) {
      const startedAt = voiceEligibleSince.get(key);
      if (startedAt === undefined) { voiceEligibleSince.set(key, now); continue; }
      if (now - startedAt < requiredMs) continue;
      const amount = xpAmount(member, settings.voiceMultiplier, settings);
      if (!amount) { voiceEligibleSince.set(key, now); continue; }
      const result = await awardXp(guild.id, member.id, amount, "voice", settings.maxLevel);
      voiceEligibleSince.set(key, now);
      await processLevelChange(member, result.before.level, result.after.level, settings.announcementChannelId);
    }
  } finally {
    voiceGuildsProcessing.delete(guild.id);
  }
}

function processVoiceCycle(client: Client): void {
  for (const guild of client.guilds.cache.values()) {
    void processVoiceGuild(guild).catch((error) => console.error(`[LEVELING] Falha no lote de voz de ${guild.id}:`, error));
  }
}

export function startLevelingModule(client: Client): void {
  processVoiceCycle(client);
  setInterval(() => processVoiceCycle(client), 30_000).unref();
}

export async function handleLevelingVoiceState(oldState: VoiceState, newState: VoiceState): Promise<void> {
  if (oldState.channelId === newState.channelId) return;
  await processVoiceGuild(newState.guild);
}

function parseTarget(message: Message): { targetType: "channel" | "role"; targetId: string } | null { const channel = message.mentions.channels.first(); if (channel) return { targetType: "channel", targetId: channel.id }; const role = message.mentions.roles.first(); return role ? { targetType: "role", targetId: role.id } : null; }
function staff(message: Message): boolean { return !!message.member?.roles.cache.has(config.leveling.staffRoleId); }

const hackLines = [
  "Eu só precisei de uma brecha.",
  "Tem certeza de que esse XP era seu?",
  "Da próxima vez, troque a senha do cofre.",
  "O sistema piscou. Eu aproveitei.",
  "Seu esforço. Meu lucro.",
  "Você acumulou. Eu recolhi.",
  "Obrigada pela contribuição involuntária.",
  "Não foi sorte. Foi competência.",
  "Seu XP encontrou um dono melhor.",
  "Nada pessoal. Ou talvez seja.",
  "Você nem me viu chegar.",
  "Foi quase difícil. Quase.",
  "Que pena. Você estava indo tão bem.",
  "Considero isso uma taxa de distração.",
  "O crime perfeito não deixa notificações. Ops.",
  "A confiança é uma vulnerabilidade.",
  "Continue acumulando. Eu volto depois.",
  "Você chama de roubo. Eu chamo de talento.",
  "Chora baixo, estou contando meu XP.",
  "Beijinhos da Sombra.",
];

const relativeTime = (at: number) => `<t:${Math.floor(at / 1000)}:R>`;

function deleteGameMessageAfterTenSeconds(message: Message): void {
  setTimeout(() => void message.delete().catch(() => undefined), 10_000).unref();
}

async function sendGameFeedback(message: Message<true>, content: string): Promise<void> {
  const sent = await message.reply({ content, allowedMentions: { parse: [], repliedUser: false } });
  deleteGameMessageAfterTenSeconds(sent);
  deleteGameMessageAfterTenSeconds(message);
}

async function handleHackGame(message: Message<true>, command: "!hack" | "!anti"): Promise<void> {
  const member = message.member;
  if (!member) return;
  const { settings } = await guildConfig(message.guildId);
  if (!settings.enabled) {
    await sendGameFeedback(message, "O jogo de XP está desativado neste servidor.");
    return;
  }
  if (command === "!anti") {
    const anti = await activateAnti(message.guildId, member.id);
    const next = anti.stack === 3 ? "Seu próximo ciclo abre" : "Você pode reforçar a proteção";
    const feedback = anti.status === "active"
      ? `Antivírus ativo até ${relativeTime(anti.at)}. Proteção ${anti.stack}/3.`
      : `Seu antivírus ainda está ativo. ${next} ${relativeTime(anti.at)}.`;
    await sendGameFeedback(message, feedback);
    return;
  }

  const targetId = /^!hack\s+<@!?(\d+)>$/iu.exec(message.content.trim())?.[1];
  const target = targetId && targetId !== member.id ? await message.guild.members.fetch(targetId).catch(() => null) : null;
  if (!target || target.user.bot) {
    await sendGameFeedback(message, "Use `!hack @usuario` mencionando outro membro do servidor.");
    return;
  }
  const result = await hackXp(message.guildId, member.id, target.id, settings.maxLevel);
  if (result.status === "protected") {
    await sendGameFeedback(message, "A Prisma não conseguiu hackear essa pessoa porque ela está protegida.");
    return;
  }
  if (result.status !== "success") {
    const feedback = result.status === "cooldown" ? `Você pode usar \`!hack\` de novo ${relativeTime(result.at)}.`
      : result.status === "level" ? "Você precisa chegar ao nível 6 para usar `!hack`."
        : result.status === "repeat_target" ? "Você já hackeou essa pessoa neste ciclo. Escolha outro alvo."
        : "Essa pessoa não tem XP suficiente para ser hackeada.";
    await sendGameFeedback(message, feedback);
    return;
  }
  const xp = result.xp;
  const line = hackLines[Math.floor(Math.random() * hackLines.length)];
  const card = await generateHackCard(member, target, xp, line).catch((error) => {
    console.error("[LEVELING] Falha ao gerar card de hack:", error);
    return null;
  });
  await Promise.allSettled([
    message.reply({
      content: `**<@${target.id}>** foi hackeado com sucesso! Use \`!anti\` para se proteger de roubos de XP.`,
      files: card ? [new AttachmentBuilder(card, { name: "prismoria-hack.png" })] : [],
      allowedMentions: { parse: [], users: [target.id], repliedUser: false },
    }),
    processLevelChange(member, result.attackerBefore, result.attackerAfter, settings.announcementChannelId),
    result.targetBefore !== result.targetAfter
      ? getRewards(message.guildId).then((rewards) => syncReward(target, rewards, result.targetAfter))
      : undefined,
  ]);
}

async function handlePrefixCommand(message: Message): Promise<boolean> {
  const input = message.content.trim(); const command = input.split(/\s+/, 1)[0]?.toLowerCase();
  if (command === "!hack" || command === "!anti") {
    if (message.inGuild()) await handleHackGame(message, command);
    return true;
  }
  if (!["!addb", "!remb", "!add-chat", "!remove-chat", "!add-voice", "!remove-voice", "!listab", "!addl", "!removel", "!levels", "!testep", "!testp", "!disparar-levels", "!rank", "!top"].includes(command)) return false;
  if (!message.guild || !message.member) return true;
  const publicCommand = command === "!rank" || command === "!top";
  if (publicCommand && message.channelId !== config.leveling.publicCommandChannelId) {
    const notice = await message.reply(`Use este comando de evolucao somente em <#${config.leveling.publicCommandChannelId}>.`);
    setTimeout(() => void notice.delete().catch(() => undefined), 5_000).unref();
    return true;
  }
  if (command === "!rank") { await sendRank(message, message.mentions.members?.first() ?? message.member); return true; }
  if (command === "!top") {
    const rows = await getLeaderboard(message.guild.id, 1_000);
    const fetchedMembers = await message.guild.members.fetch().catch(() => null);
    const members = fetchedMembers ?? message.guild.members.cache;
    const staleRows = fetchedMembers ? rows.filter((row) => !fetchedMembers.has(row.userId)) : [];
    await Promise.all(staleRows.map((row) => removeMemberLevel(row.guildId, row.userId)));
    const activeRows = rows.filter((row) => members.has(row.userId)).slice(0, 5);
    const ranking = activeRows.map((row, index) =>
      `**${String(index + 1).padStart(2, "0")} <@${row.userId}> - Nível ${row.level}** • ${row.xpTotal.toLocaleString("pt-BR")} XP`,
    ).join("\n");
    const components: APIContainerComponent[] = [{
      type: ComponentType.Container,
      accent_color: 0x7c5cff,
      components: [
        { type: ComponentType.TextDisplay, content: "## Ranking de Evolução\n-# Os membros com maior experiência acumulada no servidor." },
        { type: ComponentType.Separator, divider: true, spacing: SeparatorSpacingSize.Small },
        { type: ComponentType.TextDisplay, content: ranking ? `**Lista de Membros**\n\n>>> ${ranking}` : "**Membros**\n\nAinda não há participantes no ranking." },
        { type: ComponentType.Separator, divider: true, spacing: SeparatorSpacingSize.Small },
        { type: ComponentType.TextDisplay, content: `-# Prismoria • Sistema de Evolução • ${panelDate()}` },
      ],
    }];
    try {
      const cardEntries = activeRows.flatMap((row, index) => {
        const member = members.get(row.userId);
        return member ? [{ member, level: row.level, xpTotal: row.xpTotal, position: index + 1 }] : [];
      });
      const card = await generateTop10Card(cardEntries);
      await message.reply({
        files: [new AttachmentBuilder(card, { name: `top-5-${message.guild.id}.png` })],
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      console.error(`[LEVELING] Falha ao gerar card do top 10 em ${message.guild.id}:`, error);
      await message.reply({ components, flags: ["IsComponentsV2"], allowedMentions: { parse: [] } });
    }
    return true;
  }
  if (!staff(message)) { await message.reply(`Somente <@&${config.leveling.staffRoleId}> pode usar este comando.`); return true; }
  if (command === "!disparar-levels") {
    if (!message.channel.isSendable()) return true;
    if (levelReplayGuilds.has(message.guild.id)) {
      await message.channel.send("A fila de cards de nível já está em andamento.");
      return true;
    }
    const settings = await getSettings(message.guild.id);
    await message.channel.send(`Fila de cards iniciada. Uma pessoa será publicada a cada 10 minutos em <#${settings.announcementChannelId}>.`);
    void replayExistingLevels(message.guild, settings.announcementChannelId)
      .then((total) => console.log(`[LEVELING] Fila de cards concluída em ${message.guild?.id}: ${total} pessoa(s).`))
      .catch((error) => console.error(`[LEVELING] Falha na fila de cards existentes em ${message.guild?.id}:`, error));
    return true;
  }
  if (command === "!testep" || command === "!testp") {
    const level = Number(input.match(/^!teste?p\s+(\d{1,3})(?:\s|$)/i)?.[1]);
    if (!Number.isInteger(level) || level < 1 || level > 100) { await message.reply("Use `!testep <nivel> [@membro]`."); return true; }
    const storedReward = (await getRewards(message.guild.id)).find((item) => item.level === level);
    const reward = storedReward ? rewardWithCorrectedCopy(storedReward) : undefined;
    if (!reward) { await message.reply(`O nivel ${level} ainda nao possui cargo configurado.`); return true; }
    const member = message.mentions.members?.first() ?? message.member;
    try {
      const card = await generateLevelUpCard(member, reward);
      await message.reply({
        content: levelUpAnnouncement(member),
        files: [new AttachmentBuilder(card, { name: `nivel-${reward.level}-${member.id}.png` })],
        allowedMentions: { parse: [], users: [member.id] },
      });
    } catch (error) {
      console.error(`[LEVELING] Falha ao gerar card de teste para ${member.id}:`, error);
      await message.reply({ components: levelUpMessageComponents(member, reward), flags: ["IsComponentsV2"], allowedMentions: { parse: [], users: [member.id] } });
    }
    return true;
  }
  if (command === "!listab") {
    const entries = (await Promise.all([getBlacklist(message.guild.id, "chat"), getBlacklist(message.guild.id, "voice")])).flat();
    const unique = [...new Map(entries.map((entry) => [`${entry.targetType}:${entry.targetId}`, entry])).values()];
    await message.reply(unique.length ? unique.map((entry) => `<${entry.targetType === "channel" ? "#" : "@&"}${entry.targetId}>`).join("\n") : "A lista negra esta vazia.");
    return true;
  }
  const shortBlacklistMatch = input.match(/^!(addb|remb)(?:\s|$)/i);
  if (shortBlacklistMatch) {
    const target = parseTarget(message);
    if (!target) { await message.reply(`Use \`!${shortBlacklistMatch[1].toLowerCase()} #canal\` ou \`!${shortBlacklistMatch[1].toLowerCase()} @cargo\`.`); return true; }
    const types: ("chat" | "voice")[] = ["chat", "voice"];
    for (const type of types) {
      const entry = { guildId: message.guild.id, type, ...target };
      if (shortBlacklistMatch[1].toLowerCase() === "addb") await addBlacklist(entry); else await removeBlacklist(entry);
    }
    invalidate(message.guild.id);
    await message.reply("Lista negra atualizada.");
    return true;
  }
  const blacklistMatch = command.match(/^!(add|remove)-(chat|voice)$/); if (blacklistMatch) { const target = parseTarget(message); if (!target) { await message.reply("Mencione um canal ou cargo."); return true; } const entry = { guildId: message.guild.id, type: blacklistMatch[2] as "chat" | "voice", ...target }; if (blacklistMatch[1] === "add") await addBlacklist(entry); else await removeBlacklist(entry); invalidate(message.guild.id); await message.reply("Blacklist atualizada."); return true; }
  if (command === "!levels") { const rewards = await getRewards(message.guild.id); await message.reply(rewards.length ? rewards.map((item) => `Nivel ${item.level}: <@&${item.roleId}>`).join("\n") : "Nenhum cargo de evolucao configurado."); return true; }
  const shortLevel = input.match(/^!(?:addl|removel)\s+(\d{1,3})(?:\s|$)/i)?.[1];
  const legacyLevel = input.match(/nivel\((\d{1,3})\)/i)?.[1];
  const level = Number(shortLevel ?? legacyLevel);
  if (!Number.isInteger(level) || level < 1 || level > 100) { await message.reply(command === "!addl" ? "Use `!addl <nivel> @cargo`." : "Use `!removel <nivel>`."); return true; }
  if (command === "!removel") {
    const existing = (await getRewards(message.guild.id)).find((item) => item.level === level);
    await removeReward(message.guild.id, level);
    const remaining = await getRewards(message.guild.id);
    if (existing && !remaining.some((item) => item.roleId === existing.roleId)) await clearLevelBenefitPermissions(message.guild, existing.roleId);
    await syncLevelBenefitPermissions(message.guild, remaining);
    await message.reply(`Recompensa do nivel ${level} removida e permissoes sincronizadas.`);
    return true;
  }
  const role = message.mentions.roles.first();
  if (!role) { await message.reply("Use `!addl <nivel> @cargo`."); return true; }
  const existing = (await getRewards(message.guild.id)).find((item) => item.level === level);
  const copy = rewardCopy[level] ?? ["✦", `Novo marco no nivel ${level}`, "Marco conquistado"];
  await setReward({ guildId: message.guild.id, level, roleId: role.id, emoji: copy[0], title: copy[1], shortMessage: copy[2] });
  const rewards = await getRewards(message.guild.id);
  if (existing && existing.roleId !== role.id && !rewards.some((item) => item.roleId === existing.roleId)) await clearLevelBenefitPermissions(message.guild, existing.roleId);
  await syncLevelBenefitPermissions(message.guild, rewards);
  await message.reply(`Nivel ${level} vinculado a ${role} e permissoes sincronizadas.`);
  return true;
}

async function sendRank(target: Message, member: GuildMember): Promise<void> {
  const record = await getMemberLevel(member.guild.id, member.id);
  const settings = await getSettings(member.guild.id);
  const xp = record?.xpTotal ?? 0;
  const level = calculateLevel(xp, settings.maxLevel);
  const levelStartXp = getTotalXpRequired(level);
  const nextLevelXp = level >= settings.maxLevel ? levelStartXp : getTotalXpRequired(level + 1);
  const levelProgressXp = Math.max(0, xp - levelStartXp);
  const levelRequiredXp = Math.max(0, nextLevelXp - levelStartXp);
  const percent = level >= settings.maxLevel ? 100 : Math.floor((levelProgressXp / levelRequiredXp) * 100);
  const filled = Math.max(0, Math.min(10, Math.round(percent / 10)));
  const progressBar = `${"▰".repeat(filled)}${"▱".repeat(10 - filled)}`;
  const rewards = await getRewards(member.guild.id);
  const current = [...rewards].reverse().find((item) => item.level <= level);
  const next = rewards.find((item) => item.level > level);
  const position = await getRankPosition(member.guild.id, xp);
  const roleColor = current ? member.guild.roles.cache.get(current.roleId)?.color : undefined;
  const avatarUrl = member.displayAvatarURL({ size: 256, forceStatic: true });

  const components: APIContainerComponent[] = [{
    type: ComponentType.Container,
    accent_color: roleColor || member.displayColor || 0x7c5cff,
    components: [
      {
        type: ComponentType.Section,
        components: [{
          type: ComponentType.TextDisplay,
          content: [
            "## Progresso de Evolução",
            `### Nível ${level}`,
            level >= settings.maxLevel
              ? "**Evolução máxima alcançada**"
              : `**${levelProgressXp.toLocaleString("pt-BR")} / ${levelRequiredXp.toLocaleString("pt-BR")} XP**`,
            `${progressBar} **${percent}%\n**`,
            "-# Cada conversa fortalece sua presença. Continue participando e avance na jornada.",
          ].join("\n"),
        }],
        accessory: {
          type: ComponentType.Thumbnail,
          media: { url: avatarUrl },
          description: "Avatar do membro",
        },
      },
      { type: ComponentType.Separator, divider: true, spacing: SeparatorSpacingSize.Small },
      {
        type: ComponentType.TextDisplay,
        content: `**Cargo atual**\n${current ? `<@&${current.roleId}>` : "Nenhum marco desbloqueado"}\n\n**Posição no servidor**\n#${position}`,
      },
      { type: ComponentType.Separator, divider: true, spacing: SeparatorSpacingSize.Small },
      {
        type: ComponentType.TextDisplay,
        content: next
          ? `**Próximo marco**\n<@&${next.roleId}>\n\n-# Disponível no nível ${next.level}`
          : "**Jornada concluída**\nTodos os marcos foram conquistados.",
      },
      { type: ComponentType.Separator, divider: true, spacing: SeparatorSpacingSize.Small },
      { type: ComponentType.TextDisplay, content: `-# Prismoria • Sistema de Evolução • ${panelDate()}` },
    ],
  }];

  try {
    const card = await generateRankCard(member, {
      currentLevel: level,
      currentLevelXp: levelProgressXp,
      xpRequired: levelRequiredXp,
      serverPosition: position,
    });
    await target.reply({
      files: [new AttachmentBuilder(card, { name: `rank-${member.id}.png` })],
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    console.error(`[LEVELING] Falha ao gerar card de rank para ${member.id}:`, error);
    await target.reply({ components, flags: ["IsComponentsV2"], allowedMentions: { parse: [] } });
  }
}

export async function syncLevelingRoles(
  guild: Guild,
  members?: Collection<Snowflake, GuildMember>,
): Promise<void> {
  const rewards = await getRewards(guild.id);
  if (!rewards.length) return;
  const updatedChannels = await syncLevelBenefitPermissions(guild, rewards);
  console.log(`[LEVELING] Beneficios aplicados em ${updatedChannels} sobrescrita(s) de canal.`);
  members ??= await guild.members.fetch();
  for (const member of members.values()) {
    if (member.user.bot) continue;
    await removeExistingLevelEmoji(member, rewards);
    const level = await getMemberLevel(guild.id, member.id);
    if (level) await syncReward(member, rewards, level.level);
  }
}

export async function handleLevelingMemberRemove(member: Pick<GuildMember, "guild" | "id">): Promise<void> {
  const key = `${member.guild.id}:${member.id}`;
  chatCooldowns.delete(key);
  voiceEligibleSince.delete(key);
  await removeMemberLevel(member.guild.id, member.id);
}
