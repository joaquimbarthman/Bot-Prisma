import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { ChannelType, Collection, OverwriteType, PermissionFlagsBits, PermissionsBitField, type Client, type Guild, type GuildBasedChannel, type GuildMember, type Interaction, type Message } from "discord.js";
import { commands } from "../src/commands.js";
import { config } from "../src/config.js";
import { authorizedAudience, channelAudience } from "../src/modules/ai/channel-policy.js";
import { determineContextNeeds, publicGuildContext, selectAuthorizedMemories } from "../src/modules/ai/context-builder.js";
import { originPrefix, type ContextOrigin } from "../src/modules/ai/context-origin.js";
import { ConversationAccess } from "../src/modules/ai/conversation-access.js";
import { groupDailyChannels } from "../src/modules/ai/daily-summary.js";
import { handleAiInteraction, handleAiMessage } from "../src/modules/ai/index.js";
import { decideMemoryPersistence } from "../src/modules/ai/memory-policy.js";
import { getGuildConversationAccess, readGuildChannelBlocks } from "../src/modules/ai/runtime.js";
import type { HistoryItem, PrismaMemory, PrismaMessage, UserSettings } from "../src/modules/ai/store.js";

let lastId = 7000;
const nextId = () => String(++lastId);
const community = new PermissionsBitField([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.SendMessages, PermissionFlagsBits.SendMessagesInThreads, PermissionFlagsBits.Connect]);
const noPermissions = new PermissionsBitField();
type TurnServices = NonNullable<Parameters<typeof handleAiMessage>[2]>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  const id = nextId();
  const channels = new Collection<string, GuildBasedChannel>();
  const members = new Collection<string, GuildMember>();
  const roles = { everyone: { id, permissions: community }, cache: new Map([[config.verification.verifiedRoleId, {
    id: config.verification.verifiedRoleId, permissions: community,
  }], [config.privilegedRoleIds[0], { id: config.privilegedRoleIds[0], permissions: community }]]) };
  const me = { id: nextId() };
  const guild = { id, name: "Comunidade", description: null, features: [], members: { me, cache: members }, roles,
    channels: { cache: channels, fetch: async (id: string) => channels.get(id) ?? null },
    presences: { cache: new Map() } } as unknown as Guild;
  const memberId = nextId().padStart(18, "1");
  const member = { id: memberId, displayName: "Pessoa", guild, roles: { cache: new Collection() } } as unknown as GuildMember;
  members.set(memberId, member);
  const client = { user: { id: me.id } } as Client;
  function channel(type = ChannelType.GuildText, visibility = "public", parent?: GuildBasedChannel) {
    const id = nextId();
    const typing: string[] = [];
    const sent: string[] = [];
    const discordHistory = new Collection<string, Message<true>>();
    const overwrites = new Collection();
    if (visibility === "ticket") overwrites.set(memberId, { id: memberId, type: OverwriteType.Member, allow: community, deny: noPermissions });
    if (visibility === "voice-role") {
      overwrites.set(config.privilegedRoleIds[0], { id: config.privilegedRoleIds[0], type: OverwriteType.Role, allow: community, deny: noPermissions });
      overwrites.set("separate-member", { id: "separate-member", type: OverwriteType.Member, allow: noPermissions,
        deny: new PermissionsBitField(PermissionFlagsBits.ViewChannel) });
    }
    const value = {
      id, type, guild, guildId: guild.id, parent, parentId: parent?.id, nsfw: false,
      isThread: () => [ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread].includes(type),
      permissionOverwrites: { cache: overwrites },
      permissionsFor: (role: { id: string }) => {
        if (role.id === me.id || role.id === memberId) return community;
        if (visibility === "voice-role") return role.id === config.privilegedRoleIds[0] ? community
          : new PermissionsBitField(community).remove(PermissionFlagsBits.SendMessages);
        if (visibility === "game-no-history") return new PermissionsBitField(community).remove(PermissionFlagsBits.ReadMessageHistory);
        if (visibility === "visible-category") return new PermissionsBitField(PermissionFlagsBits.ViewChannel);
        return visibility === "public" || (visibility === "verified" && role.id === config.verification.verifiedRoleId)
          ? community : noPermissions;
      },
      sendTyping: async () => { typing.push(id); },
      messages: { fetch: async () => discordHistory },
    } as unknown as GuildBasedChannel;
    channels.set(id, value);
    return { value, sent, typing, discordHistory };
  }
  const main = channel();
  const other = channel();
  const author = { id: memberId, username: "Pessoa", bot: false };
  function message(destination = main, content = "Prisma, oi") {
    const id = nextId();
    return {
      id, channel: destination.value, channelId: destination.value.id, guild, guildId: guild.id, member, author,
      inGuild: () => true, content, cleanContent: content, createdTimestamp: Date.now(), createdAt: new Date(),
      mentions: { users: new Collection(), everyone: false },
      reply: async (options: { content: string }) => {
        destination.sent.push(options.content);
        return { id: nextId(), createdTimestamp: Date.now(), createdAt: new Date() };
      },
    } as unknown as Message<true>;
  }
  const settings: UserSettings = {
    nickname: "", aboutMe: "", birthday: "", allowMentions: true, memoryEnabled: true, spontaneousInteractions: true,
  };
  const written: PrismaMessage[] = [];
  const learned: string[] = [];
  const services: TurnServices = {
    getSettings: async () => ({ ...settings }),
    getPrismaState: async () => ({ relationship: { attitudeScore: 0 } }) as Awaited<ReturnType<NonNullable<TurnServices["getPrismaState"]>>>,
    getPrismaThought: async () => null,
    listPrismaOperatorRules: async () => [],
    buildPrismaPersonalContext: async () => ({ learnedProfile: null, relevantMemories: [], emotionalState: undefined, selfLearnings: [] }),
    recentHistory: async (_user, channelId, _limit, _chars, origin) => written
      .filter(row => row.channelId === channelId && origin?.guildId === row.guildId && origin?.audience === row.channelAudience)
      .map((row): HistoryItem => ({ discordId: row.userId, channelId, role: row.authorIsPrisma ? "assistant" : "user", content: row.content, createdAt: row.createdAt })),
    addPrismaMessage: async row => { written.push(row); },
    learnFromInteraction: async turn => { learned.push(turn.content); },
    applyPrismaStateUpdate: async () => true,
    generateReply: async (_id, _settings, _state, _history, content) => ({
      reply: `Entendi: ${content}.`, stateUpdate: {}, emotionalUpdate: {}, memoryCandidates: [],
      messageUnderstanding: { confidence: 1, needsClarification: false },
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0, estimatedCostBrl: 0 },
    }),
  };
  function command(name: string, action: string, selected = main.value, permitted = true) {
    const replies: string[] = [];
    const flags: string[][] = [];
    const interaction = {
      isChatInputCommand: () => true, inCachedGuild: () => true, guildId: guild.id, guild, commandName: name,
      memberPermissions: permitted ? new PermissionsBitField(PermissionFlagsBits.ManageGuild) : noPermissions,
      options: { getSubcommand: () => action, getChannel: () => selected, getString: () => memberId, getBoolean: () => action === "liberar" },
      deferReply: async (options: { flags: string[] }) => { flags.push(options.flags); },
      reply: async (options: { content: string; flags: string[] }) => { replies.push(options.content); flags.push(options.flags); },
      editReply: async (content: string) => { replies.push(content); },
    } as unknown as Interaction;
    return { interaction, replies, flags };
  }
  return { client, guild, member, main, other, channel, message, settings, services, written, learned, command };
}

async function setup(t: TestContext) {
  const f = fixture();
  const oldDir = config.dataDir;
  const oldAi = { ...config.prismaAi };
  config.dataDir = await mkdtemp(path.join(tmpdir(), "prisma-multichannel-"));
  const temp = config.dataDir;
  Object.assign(config.prismaAi, { enabled: true, multichannel: true, generalChannelId: f.main.value.id });
  t.after(async () => {
    config.dataDir = oldDir;
    Object.assign(config.prismaAi, oldAi);
    await rm(temp, { recursive: true, force: true });
  });
  return {
    ...f, send: (message: Message) => handleAiMessage(f.client, message, f.services),
    manage: async (name: string, action: string, selected?: GuildBasedChannel, permit?: boolean) => {
      const command = f.command(name, action, selected, permit);
      assert.equal(await handleAiInteraction(command.interaction), true);
      return command;
    },
  };
}

test("responde no canal principal e no secundário e aceita retorno ao modo de canal único", async t => {
  const f = await setup(t);
  await f.manage("converstionall", "on");
  assert.equal(await f.send(f.message()), true);
  assert.equal(await f.send(f.message(f.other)), true);
  assert.equal(f.main.sent.length, 1);
  assert.equal(f.other.sent.length, 1);
  config.prismaAi.multichannel = false;
  assert.equal(await f.send(f.message(f.other)), false);
});

test("restringe abuso direto em dois níveis e permite reverter o bloqueio por ID", async t => {
  const f = await setup(t);
  await f.manage("converstionall", "on");
  config.prismaAi.userCooldownSeconds = 0;
  assert.equal(await f.send(f.message(f.main, "Prisma, errou, resolve de novo")), true);
  assert.equal(await f.send(f.message(f.main, "Prisma, sua idiota")), true);
  assert.match(f.main.sent.at(-1)!, /10 minutos/);
  assert.equal(await f.send(f.message(f.other)), false);

  const denied = f.command("restriuser", "liberar", f.main.value, false);
  assert.equal(await handleAiInteraction(denied.interaction), true);
  assert.match(denied.replies[0], /Gerenciar servidor/);
  assert.equal(await f.send(f.message(f.other)), false);

  await f.manage("restriuser", "liberar");
  assert.equal(await f.send(f.message(f.main, "Prisma, você deve se matar agora")), true);
  assert.match(f.main.sent.at(-1)!, /24 horas/);
  assert.equal(await f.send(f.message(f.other)), false);

  await f.manage("restriuser", "bloquear");
  assert.equal(await f.send(f.message(f.main)), false);
  await f.manage("restriuser", "liberar");
  assert.equal(await f.send(f.message(f.main)), true);
});

test("restringe a quarta solicitação de cálculo complexo, sem contar contas simples", async t => {
  const f = await setup(t);
  await f.manage("converstionall", "on");
  config.prismaAi.userCooldownSeconds = 0;
  const ask = (content: string) => f.send(f.message(f.main, content));
  assert.equal(await ask("Prisma, quanto é 1 + 1?"), true);
  for (const content of ["Prisma, calcule a integral de x²", "Prisma, resolva 3 * 6 + 4 / 2", "Prisma, calcule o determinante da matriz"]) {
    assert.equal(await ask(content), true);
    assert.match(f.main.sent.at(-1)!, /Entendi/);
  }
  assert.equal(await ask("Prisma, encontre a derivada de x³"), true);
  assert.match(f.main.sent.at(-1)!, /10 minutos.*cálculos complexos/);
  assert.equal(await f.send(f.message(f.other)), false);
});

test("usa o acesso ao histórico do canal quando a categoria é apenas visível", async t => {
  const f = await setup(t);
  const category = f.channel(ChannelType.GuildCategory, "visible-category");
  const main = f.channel(ChannelType.GuildText, "public", category.value);
  const other = f.channel(ChannelType.GuildText, "public", category.value);
  const staffCategory = f.channel(ChannelType.GuildCategory, "staff");
  const staff = f.channel(ChannelType.GuildText, "public", staffCategory.value);
  const withoutHistory = f.channel(ChannelType.GuildText, "visible-category", category.value);
  config.prismaAi.generalChannelId = main.value.id;
  await f.manage("converstionall", "on");
  assert.equal(await f.send(f.message(main)), true);
  assert.equal(await f.send(f.message(other)), true);
  assert.equal(await f.send(f.message(staff)), false);
  assert.equal(await f.send(f.message(withoutHistory)), false);
  await f.manage("prismachannel", "block", main.value);
  assert.equal(await f.send(f.message(main)), false);
});

test("responde por texto em call comunitária com cargo de escrita e bloqueia calls privadas", async t => {
  const f = await setup(t);
  const publicCall = f.channel(ChannelType.GuildVoice, "voice-role");
  const privateCall = f.channel(ChannelType.GuildVoice, "ticket");
  await f.manage("converstionall", "on");
  assert.equal(await f.send(f.message(publicCall)), true);
  assert.equal(await f.send(f.message(privateCall)), false);
  await f.manage("prismachannel", "block", publicCall.value);
  assert.equal(await f.send(f.message(publicCall)), false);
});

test("o chat de games sem histórico permite resposta sem recuperar ou gravar conversa", async t => {
  const f = await setup(t);
  const game = f.channel(ChannelType.GuildText, "game-no-history");
  const lfgId = config.lfg.channelId;
  t.after(() => { config.lfg.channelId = lfgId; });
  config.lfg.channelId = game.value.id;
  await f.manage("converstionall", "on");
  f.services.recentHistory = async () => assert.fail("consultou o histórico");
  const generate = f.services.generateReply!;
  f.services.generateReply = async (...args) => {
    assert.deepEqual(args[3], []);
    assert.equal(args[5]?.channelExcerpt, undefined);
    return generate(...args);
  };
  assert.equal(await f.send(f.message(game, "Prisma, resume essa conversa")), true);
  assert.deepEqual(f.written, []);
  assert.deepEqual(f.learned, []);
});

test("um recado curto recebe as 100 falas anteriores do canal sem filtro por assunto ou autor", async t => {
  const f = await setup(t);
  await f.manage("converstionall", "on");
  f.settings.memoryEnabled = false;
  const invite = f.message(f.main, "chama o Leos para jogar comigo ai prisma");
  const discussion = Array.from({ length: 97 }, (_, index) => f.message(f.main, `outro assunto ${index}`));
  const update = f.message(f.main, "meu fort ainda ta baixando");
  const comment = f.message(f.main, "essa merda");
  const request = f.message(f.main, "avisa ele prisma");
  const previous = [invite, ...discussion, update, comment];
  const joca = { id: nextId(), username: "Joca", bot: false };
  f.guild.members.cache.set(joca.id, { displayName: "Joca", user: joca } as GuildMember);
  for (const item of [...previous].reverse()) {
    f.main.discordHistory.set(item.id, { ...item, member: null, author: item === invite ? joca : { ...request.author, username: "Leos" },
      createdTimestamp: request.createdTimestamp - 2 * 24 * 60 * 60_000 } as unknown as Message<true>);
  }
  const fetches: Array<{ limit: number; before: string }> = [];
  const channel = request.channel as unknown as { messages: { fetch: (options: { limit: number; before: string }) => Promise<Collection<string, Message<true>>> } };
  channel.messages.fetch = async options => {
    fetches.push(options);
    return new Collection([...f.main.discordHistory.entries()].slice(0, options.limit));
  };
  const generate = f.services.generateReply!;
  f.services.generateReply = async (...args) => {
    const lines = args[5]?.channelExcerpt?.split("\n") ?? [];
    assert.equal(lines.length, 100);
    assert.match(lines[0], /Joca: "chama o Leos para jogar comigo ai prisma"/);
    assert.match(lines[98], /Leos: "meu fort ainda ta baixando"/);
    assert.match(lines[99], /Leos: "essa merda"/);
    assert.ok(!args[5]?.allowedMentionUserIds?.includes(joca.id));
    return generate(...args);
  };
  assert.equal(await f.send(request), true);
  assert.deepEqual(fetches, [{ limit: 100, before: request.id }]);
});

test("a mesma pessoa pode ter gerações simultâneas, com histórico separado e uma resposta por mensagem", async t => {
  const f = await setup(t);
  await f.manage("converstionall", "on");
  config.prismaAi.userCooldownSeconds = 0;
  const generate = f.services.generateReply!;
  const entered = deferred<void>();
  const release = deferred<void>();
  const histories = new Map<string, string[]>();
  f.services.generateReply = async (...args) => {
    histories.set(args[4], args[3].map(item => item.content));
    if (args[4].includes("aguarda")) { entered.resolve(); await release.promise; }
    return generate(...args);
  };
  const first = f.message(f.main, "Prisma, aguarda aqui");
  const main = f.send(first);
  await entered.promise;
  try {
    const second = f.message(f.other, "Prisma, segundo canal");
    const answers = await Promise.all([f.send(second), f.send(second)]);
    assert.deepEqual(answers.sort(), [false, true]);
    assert.equal(f.main.sent.length, 0);
    assert.equal(f.other.sent.length, 1);
  } finally {
    release.resolve();
    await main;
  }
  assert.equal(await f.send(f.message(f.main, "Prisma, continuação aqui")), true);
  assert.ok(histories.get("Prisma, continuação aqui")!.some(item => item.includes("aguarda aqui")));
  assert.ok(histories.get("Prisma, continuação aqui")!.every(item => !item.includes("segundo canal")));
  assert.deepEqual(histories.get("Prisma, segundo canal"), []);
});

test("bloqueia, lista e desbloqueia canal e tópicos com persistência independente do acesso por cargo", async t => {
  const f = await setup(t);
  const thread = f.channel(ChannelType.PublicThread, "public", f.other.value);
  await f.manage("converstionall", "on");
  assert.match((await f.manage("prismachannel", "list")).replies[0], /Nenhum/);
  assert.match((await f.manage("prismachannel", "block", f.other.value)).replies[0], /foi bloqueado/);
  assert.match((await f.manage("prismachannel", "block", f.other.value)).replies[0], /já está bloqueado/);
  assert.deepEqual([...await readGuildChannelBlocks(f.guild.id)], [f.other.value.id]);
  assert.deepEqual(JSON.parse(await readFile(path.join(config.dataDir, "prisma-channels", f.guild.id + ".json"), "utf8")), [f.other.value.id]);
  assert.equal(await getGuildConversationAccess(f.guild.id), true);
  assert.match((await f.manage("prismachannel", "list")).replies[0], new RegExp(f.other.value.id));
  assert.equal(await f.send(f.message(f.other)), false);
  assert.equal(await f.send(f.message(thread)), false);
  assert.equal(thread.typing.length + f.other.typing.length, 0);
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now + 61_000);
  assert.equal(await f.send(f.message(thread)), false);
  clock.mock.restore();
  assert.match((await f.manage("prismachannel", "unblock", f.other.value)).replies[0], /foi desbloqueado/);
  assert.match((await f.manage("prismachannel", "unblock", f.other.value)).replies[0], /não tem bloqueio/);
  assert.equal(await f.send(f.message(thread)), true);
});

test("uma geração em curso é descartada mesmo se o canal for desbloqueado antes do retorno da API", async t => {
  const f = await setup(t);
  await f.manage("converstionall", "on");
  const entered = deferred<AbortSignal>();
  const release = deferred<void>();
  const generate = f.services.generateReply!;
  f.services.generateReply = async (...args) => {
    entered.resolve(args[6]!.signal);
    await release.promise;
    return generate(...args);
  };
  const processing = f.send(f.message(f.other));
  const signal = await entered.promise;
  try {
    await f.manage("prismachannel", "block", f.other.value);
    await f.manage("prismachannel", "unblock", f.other.value);
    assert.equal(signal.aborted, true);
  } finally { release.resolve(); }
  assert.equal(await processing, false);
  assert.deepEqual(f.other.sent, []);
  assert.deepEqual(f.written, []);
  assert.deepEqual(f.learned, []);
});

test("bloquear o pai limpa a iniciativa pendente de um tópico", async t => {
  const f = await setup(t);
  const thread = f.channel(ChannelType.PublicThread, "public", f.main.value);
  t.mock.method(Math, "random", () => 0);
  const original = globalThis.setTimeout;
  const scheduled: NodeJS.Timeout[] = [];
  t.mock.method(globalThis, "setTimeout", (...args: Parameters<typeof setTimeout>) => {
    const timer = original(...args);
    if (args[1] === 4000) scheduled.push(timer);
    return timer;
  });
  const cleared = t.mock.method(globalThis, "clearTimeout");
  await f.send(f.message(thread, "Uma conversa longa sobre os jogos que terminaram no último sábado."));
  assert.equal(scheduled.length, 1);
  await f.manage("prismachannel", "block", f.main.value);
  assert.ok(cleared.mock.calls.some(call => call.arguments[0] === scheduled[0]));
  assert.deepEqual(thread.sent, []);
});

test("converstionall continua decidindo quem conversa e prismachannel exige Gerenciar Servidor", async t => {
  const f = await setup(t);
  const unauthorized = await f.manage("prismachannel", "block", f.other.value, false);
  assert.match(unauthorized.replies[0], /Gerenciar servidor/);
  assert.deepEqual(unauthorized.flags, [["Ephemeral"]]);
  const selectedElsewhere = await f.manage("prismachannel", "block", fixture().main.value);
  assert.match(selectedElsewhere.replies[0], /deste servidor/);
  await f.manage("converstionall", "off");
  assert.equal(await f.send(f.message(f.other)), true);
  assert.match(f.other.sent[0], /precisa do cargo/);
  assert.deepEqual(f.other.typing, []);
  await f.manage("converstionall", "on");
  assert.equal(await f.send(f.message(f.other)), true);
  assert.equal(f.other.typing.length, 1);
});

test("permite comunidade verificada e exclui staff, tickets e tópicos privados", async t => {
  const f = await setup(t);
  const verified = f.channel(ChannelType.GuildText, "verified");
  assert.equal(channelAudience(verified.value), "verified");
  const denied = [f.channel(ChannelType.GuildText, "staff"), f.channel(ChannelType.GuildText, "ticket"),
    f.channel(ChannelType.PrivateThread, "public", f.main.value)];
  for (const channel of denied) assert.equal(await authorizedAudience(channel.value), null);
  await f.manage("converstionall", "on");
  assert.equal(await f.send(f.message(verified)), true);
  for (const channel of denied) assert.equal(await f.send(f.message(channel)), false);
});

test("memória pessoal cruza canais somente com origem pública autorizada", async t => {
  const f = await setup(t);
  const verified = f.channel(ChannelType.GuildText, "verified");
  const origin = (channelId: string, audience: ContextOrigin["audience"]): ContextOrigin => ({ guildId: f.guild.id, channelId, audience });
  const memory = (content: string, source?: ContextOrigin): PrismaMemory => ({ userId: f.member.id, memoryType: "interest",
    memoryKey: source && originPrefix(source) + "interest:music", content, importance: 80, confidence: 90 });
  const memories = [
    memory("Gosta de rap.", origin(f.main.value.id, "public")),
    memory("Gosta de rock.", origin(verified.value.id, "verified")),
    memory("Gosta de jazz."),
    memory("Gosta de samba.", { ...origin(f.main.value.id, "public"), localOnly: true }),
  ];
  const access = new ConversationAccess(f.other.value, f.member);
  t.after(() => access.dispose());
  assert.equal(await access.start(), true);
  const scope = { guild: f.guild, origin: origin(f.other.value.id, "public"), access };
  const needs = determineContextNeeds("lembra minha música favorita?");
  assert.deepEqual((await selectAuthorizedMemories(memories, needs, scope)).map(item => item.content), ["Gosta de rap."]);
  assert.equal(decideMemoryPersistence(memories[0], [memory("Gosta de rap.", scope.origin)]).action, "SAVE");
  await f.manage("prismachannel", "block", f.main.value);
  await assert.rejects(access.check());
  const newTurn = new ConversationAccess(f.other.value, f.member);
  t.after(() => newTurn.dispose());
  assert.equal(await newTurn.start(), true);
  assert.deepEqual(await selectAuthorizedMemories(memories, needs, { ...scope, access: newTurn }), []);
});

test("memória desativada preserva a resposta e impede histórico persistido e aprendizado", async t => {
  const f = await setup(t);
  await f.manage("converstionall", "on");
  f.settings.memoryEnabled = false;
  f.services.recentHistory = async () => assert.fail("histórico persistido foi consultado");
  f.services.buildPrismaPersonalContext = async (_id, settings) => {
    assert.equal(settings.memoryEnabled, false);
    return { learnedProfile: null, relevantMemories: [], emotionalState: undefined, selfLearnings: [] };
  };
  assert.equal(await f.send(f.message(f.other)), true);
  assert.deepEqual(f.written, []);
  assert.deepEqual(f.learned, []);
});

test("falha da API avisa uma vez e outro canal continua respondendo", async t => {
  const f = await setup(t);
  await f.manage("converstionall", "on");
  const generate = f.services.generateReply!;
  f.services.generateReply = async (...args) => {
    if (args[4].includes("falha")) throw new Error("provedor indisponível");
    return generate(...args);
  };
  const broken = f.message(f.main, "Prisma, falha");
  await assert.rejects(f.send(broken), /provedor indisponível/);
  assert.equal(await f.send(broken), false);
  assert.equal(f.main.sent.length, 1);
  assert.equal(f.written.length, 0);
  assert.equal(await f.send(f.message(f.other)), true);
});

test("uma falha ao salvar depois do envio não produz outra resposta", async t => {
  const f = await setup(t);
  await f.manage("converstionall", "on");
  f.services.addPrismaMessage = async () => { throw new Error("armazenamento indisponível"); };
  assert.equal(await f.send(f.message(f.other)), true);
  assert.equal(f.other.sent.length, 1);
  assert.deepEqual(f.learned, []);
});

test("mantém a ordem de resposta dentro de um canal com duas mensagens em fila", async t => {
  const f = await setup(t);
  await f.manage("converstionall", "on");
  config.prismaAi.userCooldownSeconds = 0;
  const entered = deferred<void>();
  const release = deferred<void>();
  const generate = f.services.generateReply!;
  f.services.generateReply = async (...args) => {
    if (args[4].includes("primeira")) { entered.resolve(); await release.promise; }
    return generate(...args);
  };
  const first = f.send(f.message(f.other, "Prisma, primeira"));
  await entered.promise;
  const second = f.send(f.message(f.other, "Prisma, segunda"));
  release.resolve();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.match(f.other.sent[0], /primeira/);
  assert.match(f.other.sent[1], /segunda/);
});

test("configuração corrompida fecha o canal e falha de gravação é reportada", async t => {
  const f = await setup(t);
  const directory = path.join(config.dataDir, "prisma-channels");
  await mkdir(directory);
  await writeFile(path.join(directory, f.guild.id + ".json"), "{");
  assert.equal(await f.send(f.message()), false);
  assert.deepEqual(f.main.typing, []);
  assert.match((await f.manage("prismachannel", "block")).replies[0], /Não consegui acessar/);
  await writeFile(path.join(directory, f.guild.id + ".json"), "[]");
  await mkdir(path.join(directory, f.guild.id + ".json.tmp"));
  assert.match((await f.manage("prismachannel", "block")).replies[0], /Não consegui acessar/);
  assert.deepEqual([...await readGuildChannelBlocks(f.guild.id)], []);
});

test("resumo agrupa por servidor, canal e audiência e ignora registros sem origem verificável", () => {
  const base = { guildId: "1", channelId: "2", userId: "3", authorIsPrisma: false, content: "Assunto", createdAt: new Date().toISOString() };
  const groups = groupDailyChannels({ userId: "3", summaryDate: "2026-11-29", messages: [
    { ...base, messageId: "1" },
    { ...base, messageId: "2", channelAudience: "public" },
    { ...base, messageId: "3", channelAudience: "verified" },
    { ...base, messageId: "4", channelId: "4", channelAudience: "public" },
  ] });
  assert.deepEqual(groups.map(item => item.batch.messages.map(message => message.messageId)), [["2"], ["3"], ["4"]]);
});

test("inclui somente metadados públicos do servidor quando o assunto é relevante", () => {
  assert.equal(publicGuildContext({ name: "Comunidade", description: "Privada", features: [] }, "oi prisma"), undefined);
  assert.deepEqual(publicGuildContext({ name: "Comunidade", description: "Privada", features: [] }, "nome do servidor?"),
    { name: "Comunidade", discoveryDescription: undefined });
  assert.deepEqual(publicGuildContext({ name: "Comunidade", description: "Pública", features: ["DISCOVERABLE"] }, "sobre a comunidade"),
    { name: "Comunidade", discoveryDescription: "Pública" });
});

test("mantém registro dos comandos existentes e o seletor do novo comando", () => {
  const definitions = commands;
  for (const name of ["perfil-prisma", "converstionall", "configurar-prisma", "ban"]) {
    assert.ok(definitions.some(command => command.name === name));
  }
  const channel = definitions.find(command => command.name === "prismachannel")!;
  assert.equal(channel.default_member_permissions, String(PermissionFlagsBits.ManageGuild));
  assert.deepEqual(channel.options?.map(option => option.name), ["block", "unblock", "list"]);
  assert.equal(channel.options?.[0].type, 1);
  if (channel.options?.[0].type === 1) assert.equal(channel.options[0].options?.[0].type, 7);
});
