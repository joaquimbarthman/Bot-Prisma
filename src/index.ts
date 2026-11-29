import { Client, Events, GatewayIntentBits, Partials, PermissionFlagsBits, REST, Routes, type GuildBasedChannel } from "discord.js";
import { commands } from "./commands.js";
import { config, validateConfig } from "./config.js";
import { setupCustomEmojis } from "./emoji-manager.js";
import { handleGalleryInteraction, handleGalleryMessage, refreshGalleryButtons } from "./modules/gallery/index.js";
import { startHealthServer } from "./health-server.js";
import { handleAntiSpam, handleModerationButton, handleModerationCommand, handleModerationMessage } from "./modules/moderation/moderation-feature.js";
import { handleAiInteraction, handleAiMessage, startAiCleanup } from "./modules/ai/index.js";
import { handleVerificationInteraction, handleVerificationMessage, startVerificationModule } from "./modules/verification/index.js";
import { handleReportInteraction, startReportModule } from "./modules/reports/index.js";
import { handleGameChat, redirectGameInvite, startGameChat } from "./modules/lfg/index.js";
import { handleCustomCallInteraction, handleCustomCallVoiceState, migrateCustomCalls } from "./modules/custom-calls/index.js";
import { handlePanelsInteraction, publishPanels } from "./modules/panels.js";
import { handleNewPunishmentChannel, syncPunishmentPermissions } from "./modules/moderation/punishment-role.js";
import { handleBumpMessage, startBumpReminder } from "./modules/bump-reminder/index.js";
import { grantPairedRoleOnce, syncPairedRoleGrants } from "./modules/paired-role-grant/index.js";
import { handleDirectMessage } from "./modules/direct-message/index.js";
import { handleLevelingMemberRemove, handleLevelingMessage, handleLevelingVoiceState, startLevelingModule, syncLevelingRoles } from "./modules/leveling/index.js";
import { syncLevelBenefitsForChannel } from "./modules/leveling/permissions.js";
import { interactionErrorContext, messageErrorContext, publicInteractionAction, reportPublicError, type PublicFeature } from "./public-error-reporter.js";

validateConfig();

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.DirectMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildPresences, GatewayIntentBits.GuildVoiceStates],
  partials: [Partials.Channel, Partials.Message],
});

const discordRecoveryTimeoutMs = 5 * 60_000;
let lastDiscordConnectionAt = Date.now();

function markDiscordConnected(): void {
  lastDiscordConnectionAt = Date.now();
}

client.once(Events.ClientReady, async (ready) => {
  markDiscordConnected();
  console.log(`[DISCORD] Gateway conectado como ${ready.user.tag}; iniciando módulos.`);
  const rest = new REST().setToken(config.token);
  const route = config.guildId
    ? Routes.applicationGuildCommands(config.clientId, config.guildId)
    : Routes.applicationCommands(config.clientId);
  await rest.put(route, { body: commands });
  await setupCustomEmojis(ready);
  await publishPanels(ready).catch((error) => console.error("[PAINÉIS] Falha ao publicar o menu:", error));
  await refreshGalleryButtons(ready);
  await startVerificationModule(ready);
  await startReportModule(ready);
  await startGameChat(ready);
  const guild = config.guildId ? await ready.guilds.fetch(config.guildId).catch(() => null) : ready.guilds.cache.first();
  if (guild) {
    // Buscar todos os membros usa o opcode 8, que possui um limite rigoroso no
    // Gateway. As sincronizações abaixo devem compartilhar a mesma resposta.
    const members = await guild.members.fetch().catch((error) => {
      console.error("[MEMBROS] Falha ao carregar membros para as sincronizações iniciais:", error);
      return null;
    });
    await migrateCustomCalls(guild).catch((error) => console.error("[CUSTOM-CALL] Falha ao migrar as calls existentes:", error));
    if (members) {
      const pairedRoleCount = await syncPairedRoleGrants(guild, members).catch((error) => {
        console.error("[CARGO-DUPLO] Falha ao sincronizar concessões:", error);
        return 0;
      });
      console.log(`[CARGO-DUPLO] ${pairedRoleCount} membro(s) processado(s) nesta inicialização.`);
      await syncLevelingRoles(guild, members).catch((error) => console.error("[LEVELING] Falha ao sincronizar cargos:", error));
    } else {
      console.error("[CARGO-DUPLO] Sincronização inicial ignorada porque os membros não foram carregados.");
    }
    await syncPunishmentPermissions(guild).catch((error) => console.error("[CASTIGO] Falha ao sincronizar permissões:", error));
  }
  startAiCleanup(ready);
  startBumpReminder(ready);
  startLevelingModule(ready);
  console.log(`Prisma conectado como ${ready.user.tag}. IA: ${config.openAiKey ? "ativa" : "desativada"}.`);
  console.log(`[MONITOR] Canais: ${config.monitoredChannelIds.size ? [...config.monitoredChannelIds].join(", ") : "todos os canais de texto"}.`);
  for (const channelId of config.monitoredChannelIds) {
    const channel = await ready.channels.fetch(channelId).catch(() => null);
    if (!channel || channel.isDMBased()) { console.error(`[MONITOR] Canal ${channelId} não encontrado ou não pertence a um servidor.`); continue; }
    const permissions = (channel as GuildBasedChannel).permissionsFor(ready.user);
    const missing = [
      [PermissionFlagsBits.ViewChannel, "Ver canal"],
      [PermissionFlagsBits.ReadMessageHistory, "Ver histórico"],
      [PermissionFlagsBits.ManageMessages, "Gerenciar mensagens"],
      [PermissionFlagsBits.SendMessages, "Enviar mensagens"],
    ].filter(([permission]) => !permissions?.has(permission as bigint)).map(([, name]) => name);
    if (missing.length) console.error(`[MONITOR] Canal ${channelId} sem permissões: ${missing.join(", ")}.`);
    else console.log(`[MONITOR] Canal ${channelId} pronto para censura.`);
  }
});

client.on(Events.ShardReady, (shardId) => {
  markDiscordConnected();
  console.log(`[DISCORD] Shard ${shardId} pronta.`);
});
client.on(Events.ShardResume, (shardId, replayedEvents) => {
  markDiscordConnected();
  console.log(`[DISCORD] Shard ${shardId} reconectada; ${replayedEvents} evento(s) recuperado(s).`);
});
client.on(Events.ShardDisconnect, (event, shardId) => {
  console.error(`[DISCORD] Shard ${shardId} desconectada (código ${event.code}). Tentando reconectar.`);
});
client.on(Events.ShardError, (error, shardId) => {
  console.error(`[DISCORD] Erro na shard ${shardId}:`, error);
});

client.on(Events.ChannelCreate, async (channel) => {
  await handleNewPunishmentChannel(channel).catch((error) => console.error("[CASTIGO] Falha ao proteger novo canal:", error));
  await syncLevelBenefitsForChannel(channel).catch((error) => console.error("[LEVELING] Falha ao aplicar beneficios no novo canal:", error));
});

client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
  await handleCustomCallVoiceState(oldState, newState).catch((error) => console.error(`[CUSTOM-CALL] Falha ao processar entrada ou saída da call de ${newState.id}:`, error));
  await handleLevelingVoiceState(oldState, newState).catch((error) => console.error(`[LEVELING] Falha ao atualizar tempo de voz de ${newState.id}:`, error));
});

client.on(Events.GuildMemberUpdate, async (oldMember, newMember) => {
  if (config.guildId && newMember.guild.id !== config.guildId) return;
  await grantPairedRoleOnce(newMember).catch((error) => console.error(`[CARGO-DUPLO] Falha ao processar ${newMember.id}:`, error));
});

client.on(Events.GuildMemberAdd, async (member) => {
  if (config.guildId && member.guild.id !== config.guildId) return;
  await grantPairedRoleOnce(member).catch((error) => console.error(`[CARGO-DUPLO] Falha ao processar novo membro ${member.id}:`, error));
});

client.on(Events.GuildMemberRemove, async (member) => {
  if (config.guildId && member.guild.id !== config.guildId) return;
  await handleLevelingMemberRemove(member).catch((error) => console.error(`[LEVELING] Falha ao excluir dados do membro ${member.id}:`, error));
});

client.on(Events.MessageCreate, async (message) => {
  let activeFeature: PublicFeature = "system";
  try {
    activeFeature = "moderation";
    if (await handleAntiSpam(message)) return;
    activeFeature = "system";
    if (message.channelId === config.bumpReminder.channelId) {
      await handleBumpMessage(client, message)
        .catch((error) => console.error(`[BUMP] Falha ao processar mensagem ${message.id}:`, error));
      return;
    }
    if (message.author.bot) return;
    activeFeature = "lfg"; if (await handleGameChat(message)) return;
    activeFeature = "leveling"; if (await handleLevelingMessage(message)) return;
    if (await handleDirectMessage(message)) return;
    activeFeature = "verification"; if (await handleVerificationMessage(message)) return;
    activeFeature = "gallery"; if (await handleGalleryMessage(message)) return;
    activeFeature = "moderation"; if (await handleModerationMessage(client, message)) return;
    activeFeature = "lfg"; if (await redirectGameInvite(message)) return;
    activeFeature = "ai";
    await handleAiMessage(client, message);
  } catch (error) {
    console.error(`[MENSAGEM] Falha ao processar mensagem ${message.id} no canal ${message.channelId}:`, error);
    if (message.inGuild()) {
      await Promise.all([
        reportPublicError(client, messageErrorContext(message, activeFeature), error),
        message.reply({ content: activeFeature === "ai" ? "Não consegui responder agora. A equipe foi avisada sobre o erro." : "Não consegui concluir essa ação. A equipe foi avisada sobre o erro.", allowedMentions: { repliedUser: false } }).catch(() => undefined),
      ]);
    }
  }
});

client.on(Events.MessageUpdate, async (_, message) => {
  if (message.channelId !== config.lfg.channelId) return;
  try {
    await handleGameChat(message.partial ? await message.fetch() : message);
  } catch (error) {
    console.error(`[JOGAR] Falha ao processar a edição da mensagem ${message.id}:`, error);
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  let activeFeature: PublicFeature = "system";
  try {
    if (interaction.channelId === config.bumpReminder.channelId) {
      if (interaction.isAutocomplete()) await interaction.respond([]);
      if (interaction.isCommand()) {
        await interaction.reply({
          content: `<@${interaction.user.id}>, este canal é reservado ao **/bump** do DISBOARD.`,
          flags: ["Ephemeral"],
          allowedMentions: { parse: [] },
        });
      }
      return;
    }
    if (await handlePanelsInteraction(interaction)) return;
    activeFeature = "custom-calls"; if (await handleCustomCallInteraction(interaction)) return;
    activeFeature = "reports"; if (await handleReportInteraction(interaction)) return;
    activeFeature = "verification"; if (await handleVerificationInteraction(interaction)) return;
    activeFeature = "ai"; if (await handleAiInteraction(interaction)) return;
    activeFeature = "gallery"; if (await handleGalleryInteraction(interaction)) return;
    if (interaction.isButton()) {
      activeFeature = "moderation";
      if (await handleModerationButton(interaction)) return;
    }
    if (interaction.isChatInputCommand()) { activeFeature = "moderation"; await handleModerationCommand(interaction); }
  } catch (error) {
    console.error(`[INTERACAO] Falha ao processar ${interaction.id}:`, error);
    const action = publicInteractionAction(interaction);
    if (interaction.isRepliable()) {
      const errorMessage = { content: activeFeature === "ai" ? "Não consegui concluir esta ação agora. A equipe foi avisada sobre o erro." : `Não consegui ${action}. A equipe foi avisada sobre o erro.`, flags: ["Ephemeral"] } as const;
      if (interaction.replied || interaction.deferred) await interaction.followUp(errorMessage).catch(() => undefined);
      else await interaction.reply(errorMessage).catch(() => undefined);
    }
    if (interaction.inGuild()) await reportPublicError(client, interactionErrorContext(interaction, activeFeature), error);
  }
});

client.on(Events.Error, console.error);
const healthServer = startHealthServer(client);
setInterval(() => {
  if (client.isReady()) {
    markDiscordConnected();
    return;
  }
  const disconnectedForMs = Date.now() - lastDiscordConnectionAt;
  if (disconnectedForMs < discordRecoveryTimeoutMs) return;
  console.error(`[DISCORD] Conexão indisponível há ${Math.floor(disconnectedForMs / 1000)}s; reiniciando o processo.`);
  process.exit(1);
}, 30_000).unref();
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => {
  console.log(`[SISTEMA] ${signal} recebido; encerrando conexões.`);
  client.destroy();
  healthServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5_000).unref();
});
client.login(config.token).catch((error) => {
  console.error("[DISCORD] Falha ao autenticar ou conectar:", error);
  process.exit(1);
});
