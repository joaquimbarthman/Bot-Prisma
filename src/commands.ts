import { PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import { prismaChannelTypes } from "./modules/ai/channel-policy.js";

export const commands = [
  new SlashCommandBuilder().setName("restriuser").setDescription("Controla o acesso de um usuário à conversa com a Prisma")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption(option => option.setName("id").setDescription("ID do usuário").setRequired(true).setMaxLength(20))
    .addBooleanOption(option => option.setName("liberar").setDescription("Remove a restrição do usuário")),
  new SlashCommandBuilder().setName("prismachannel").setDescription("Controla onde a Prisma pode conversar")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand(command => command.setName("block").setDescription("Bloqueia a conversa no canal")
      .addChannelOption(option => option.setName("canal").setDescription("Canal a bloquear").addChannelTypes(...prismaChannelTypes).setRequired(true)))
    .addSubcommand(command => command.setName("unblock").setDescription("Remove o bloqueio manual do canal")
      .addChannelOption(option => option.setName("canal").setDescription("Canal a desbloquear").addChannelTypes(...prismaChannelTypes).setRequired(true)))
    .addSubcommand(command => command.setName("list").setDescription("Mostra os canais bloqueados manualmente")),
  new SlashCommandBuilder().setName("perfil-prisma").setDescription("Define como a Prisma chama vc")
    .addStringOption((option) => option.setName("pronome").setDescription("Seu pronome ou uso dos cargos").setRequired(true)
      .addChoices({ name: "ele", value: "ele" }, { name: "ela", value: "ela" }, { name: "elu", value: "elu" }, { name: "Usar cargos", value: "cargos" }))
    .addStringOption((option) => option.setName("nome").setDescription("Nome preferido").setMaxLength(32)),
  new SlashCommandBuilder().setName("converstionall").setDescription("Controla o acesso à conversa com a Prisma")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((option) => option.setName("on").setDescription("Libera conversa para todos os membros"))
    .addSubcommand((option) => option.setName("off").setDescription("Restringe a conversa a Ilustres e Boosters")),
  new SlashCommandBuilder().setName("ban").setDescription("Bane um usuário pelo ID e apaga as mensagens das últimas 48 horas")
    .addStringOption((option) => option.setName("id").setDescription("ID do usuário que será banido").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers),
  new SlashCommandBuilder().setName("avisos").setDescription("Mostra os avisos de um membro")
    .addUserOption((option) => option.setName("membro").setDescription("Membro consultado").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),
  new SlashCommandBuilder().setName("limpar-avisos").setDescription("Remove todos os avisos de um membro")
    .addUserOption((option) => option.setName("membro").setDescription("Membro perdoado").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),
  new SlashCommandBuilder().setName("configurar-prisma").setDescription("Publica o menu de painéis da Prisma e das calls")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder().setName("set-pensamento").setDescription("Define o pensamento atual da Prisma")
    .addStringOption((option) => option.setName("texto").setDescription("Pensamento exibido no status da Prisma").setMinLength(1).setMaxLength(128).setRequired(true)),
  new SlashCommandBuilder().setName("clear-pensamento").setDescription("Apaga o pensamento atual da Prisma"),
].map((command) => command.toJSON());
