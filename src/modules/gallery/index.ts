import { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, ComponentType, ModalBuilder, TextInputBuilder, TextInputStyle, escapeMarkdown, type APIContainerComponent, type Client, type Interaction, type Message } from "discord.js";
import { config } from "../../config.js";
import { galleryButtons, galleryCloseEmoji, galleryTrashEmoji, nextPageEmoji, previousPageEmoji } from "../../emoji-manager.js";
import { deletePrivateReplyAfter } from "../../utils/private-reply.js";
import { aiModeration } from "../moderation/ai.js";
import { localModeration } from "../moderation/filter.js";
import { hasCensorshipBypassRole } from "../moderation/exemptions.js";
import { addGalleryComment, createGalleryPost, deleteGalleryPost, getGalleryPost, listGalleryPosts, replaceGalleryLikes, toggleGalleryLike, updateGalleryInstagram, type GalleryPost } from "./store.js";
import { prepareGalleryImage } from "./image.js";

const GALLERY_COMMENT_MAX_LENGTH = 80;
const GALLERY_LIKES_PER_PAGE = 10;
const GALLERY_COMMENTS_PER_PAGE = 5;
const photoAnnouncements = [
  "postou uma nova foto na galeria. Já curtiu?",
  "acabou de postar na galeria. Passa lá pra ver a foto!",
  "mandou uma foto nova. Se curtir, deixa um like!",
  "compartilhou um clique novo na galeria. Já deu uma olhada?",
  "tem foto nova na galeria. Bora conferir?",
];

function normalizeInstagramHandle(value: string): string | null {
  const handle = value.trim().replace(/^@/, "");
  return /^[a-z0-9._]{1,30}$/i.test(handle) ? handle : null;
}

async function blockedGalleryComment(content: string): Promise<boolean> {
  const result = await aiModeration(content);
  const local = localModeration(content);
  return result.source !== "ai" || result.flagged || local.flagged;
}

function deleteConfirmationComponents(messageId: string, result?: "confirmed" | "cancelled"): APIContainerComponent[] {
  if (result === "confirmed") return [{
    type: ComponentType.Container,
    components: [{ type: ComponentType.TextDisplay, content: "**Publicação apagada**\n-# A foto foi removida da galeria." }],
  }];
  if (result === "cancelled") return [{
    type: ComponentType.Container,
    components: [{ type: ComponentType.TextDisplay, content: "**Exclusão cancelada**\n-# A publicação continua na galeria." }],
  }];
  return [
    {
      type: ComponentType.Container,
      components: [{
        type: ComponentType.Section,
        components: [{ type: ComponentType.TextDisplay, content: "**Apagar publicação**\n-# Remova esta foto permanentemente da galeria." }],
        accessory: new ButtonBuilder()
          .setCustomId(`galeria:excluir-confirm:${messageId}`)
          .setLabel("Apagar")
          .setEmoji(galleryTrashEmoji() ?? "🗑️")
          .setStyle(ButtonStyle.Danger)
          .toJSON(),
      }],
    },
    {
      type: ComponentType.Container,
      components: [{
        type: ComponentType.Section,
        components: [{ type: ComponentType.TextDisplay, content: "**Manter publicação**\n-# Volte sem remover esta foto da galeria." }],
        accessory: new ButtonBuilder()
          .setCustomId(`galeria:excluir-cancel:${messageId}`)
          .setLabel("Voltar")
          .setEmoji(previousPageEmoji() ?? galleryCloseEmoji() ?? "↩️")
          .setStyle(ButtonStyle.Secondary)
          .toJSON(),
      }],
    },
  ];
}

function galleryPostComponents(userId: string, mediaUrl: string, caption: string, post: GalleryPost): APIContainerComponent[] {
  const header: APIContainerComponent = {
    type: ComponentType.Container,
    components: [{
      type: ComponentType.TextDisplay,
      content: caption ? `> <@${userId}>\n-# ${caption.slice(0, 150)}` : `> <@${userId}>`,
    }],
  };
  const media: APIContainerComponent = {
    type: ComponentType.Container,
    components: [{ type: ComponentType.MediaGallery, items: [{ media: { url: mediaUrl } }] }],
  };
  const interactions: APIContainerComponent = {
    type: ComponentType.Container,
    components: galleryButtons(post.likes.length, post.comments.length).map((row) => row.toJSON()),
  };
  return [header, media, interactions];
}

function galleryDetailsComponents(post: GalleryPost, messageId: string, requestedLikesPage = 0, requestedCommentsPage = 0): APIContainerComponent[] {
  const likesPageCount = Math.max(1, Math.ceil(post.likes.length / GALLERY_LIKES_PER_PAGE));
  const commentsPageCount = Math.max(1, Math.ceil(post.comments.length / GALLERY_COMMENTS_PER_PAGE));
  const likesPage = Math.max(0, Math.min(requestedLikesPage, likesPageCount - 1));
  const commentsPage = Math.max(0, Math.min(requestedCommentsPage, commentsPageCount - 1));
  const visibleLikes = post.likes.slice(likesPage * GALLERY_LIKES_PER_PAGE, (likesPage + 1) * GALLERY_LIKES_PER_PAGE);
  const likes = visibleLikes.length
    ? `-# ${visibleLikes.map((id) => `<@${id}>`).join(" ・ ")}`
    : "-# Esta foto ainda não recebeu curtidas.";

  const visibleComments = [...post.comments].reverse().slice(commentsPage * GALLERY_COMMENTS_PER_PAGE, (commentsPage + 1) * GALLERY_COMMENTS_PER_PAGE);
  const comments = visibleComments.length
    ? visibleComments.map((comment) => `-# <@${comment.userId}> ・ ${escapeMarkdown(comment.content)}`).join("\n")
    : "-# Ainda não há comentários. Seja a primeira pessoa a comentar!";

  const likesNavigation: APIContainerComponent["components"] = [];
  if (likesPageCount > 1) likesNavigation.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`galeria:detalhes-pagina:${messageId}:${likesPage - 1}:${commentsPage}`).setEmoji(previousPageEmoji() ?? "◀️").setStyle(ButtonStyle.Secondary).setDisabled(likesPage === 0),
    new ButtonBuilder().setCustomId(`galeria:detalhes-pagina:${messageId}:${likesPage + 1}:${commentsPage}`).setLabel(`${likesPage + 1}/${likesPageCount}`).setStyle(ButtonStyle.Secondary).setDisabled(true),
    new ButtonBuilder().setCustomId(`galeria:detalhes-pagina:${messageId}:${likesPage + 1}:${commentsPage}`).setEmoji(nextPageEmoji() ?? "▶️").setStyle(ButtonStyle.Secondary).setDisabled(likesPage >= likesPageCount - 1),
  ).toJSON());
  const commentsNavigation: APIContainerComponent["components"] = [];
  if (commentsPageCount > 1) commentsNavigation.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`galeria:detalhes-pagina:${messageId}:${likesPage}:${commentsPage - 1}`).setEmoji(previousPageEmoji() ?? "◀️").setStyle(ButtonStyle.Secondary).setDisabled(commentsPage === 0),
    new ButtonBuilder().setCustomId(`galeria:detalhes-pagina:${messageId}:${likesPage}:${commentsPage + 1}`).setLabel(`${commentsPage + 1}/${commentsPageCount}`).setStyle(ButtonStyle.Secondary).setDisabled(true),
    new ButtonBuilder().setCustomId(`galeria:detalhes-pagina:${messageId}:${likesPage}:${commentsPage + 1}`).setEmoji(nextPageEmoji() ?? "▶️").setStyle(ButtonStyle.Secondary).setDisabled(commentsPage >= commentsPageCount - 1),
  ).toJSON());

  return [
    { type: ComponentType.Container, components: [{ type: ComponentType.TextDisplay, content: `## Detalhes da publicação\n-# Publicada por <@${post.ownerId}>` }] },
    { type: ComponentType.Container, components: [
      { type: ComponentType.TextDisplay, content: `**Curtidas · ${post.likes.length}**\n${likes}` },
      ...likesNavigation,
    ] },
    { type: ComponentType.Container, components: [
      { type: ComponentType.TextDisplay, content: `**Comentários · ${post.comments.length}**\n${comments}` },
      ...commentsNavigation,
    ] },
  ];
}

async function removeDepartedGalleryLikes(messageId: string, post: GalleryPost, guild: import("discord.js").Guild | null): Promise<GalleryPost> {
  if (!guild || !post.likes.length) return post;
  const members = await Promise.all(post.likes.map((userId) => guild.members.fetch(userId).catch(() => null)));
  const validLikes = post.likes.filter((_, index) => members[index] !== null);
  if (validLikes.length === post.likes.length) return post;
  return await replaceGalleryLikes(messageId, validLikes) ?? { ...post, likes: validLikes };
}

function componentsWithGalleryButtons(message: Message, post: GalleryPost): APIContainerComponent[] {
  const containers = message.components
    .filter((component) => component.type === ComponentType.Container)
    .map((component) => component.toJSON() as APIContainerComponent);
  if (!containers.length) return [{
    type: ComponentType.Container,
    components: galleryButtons(post.likes.length, post.comments.length).map((row) => row.toJSON()),
  }];
  let actionIndex = -1;
  for (let index = containers.length - 1; index >= 0; index -= 1) {
    if (containers[index].components.some((component) => component.type === ComponentType.ActionRow)) {
      actionIndex = index;
      break;
    }
  }
  if (actionIndex < 0) return [...containers, {
    type: ComponentType.Container,
    components: galleryButtons(post.likes.length, post.comments.length).map((row) => row.toJSON()),
  }];
  return containers.map((container, index) => index === actionIndex ? {
    ...container,
    components: [
      ...container.components.filter((component) => component.type !== ComponentType.ActionRow),
      ...galleryButtons(post.likes.length, post.comments.length).map((row) => row.toJSON()),
    ],
  } : container);
}

function galleryCaptionFromMessage(message: Message): string {
  const contents: string[] = [];
  const visit = (component: unknown): void => {
    if (!component || typeof component !== "object") return;
    const value = component as { content?: unknown; components?: unknown[] };
    if (typeof value.content === "string") contents.push(value.content);
    value.components?.forEach(visit);
  };
  message.components.forEach((component) => visit(component.toJSON()));
  const labeled = contents.find((content) => content.startsWith("**Legenda**\n-# "));
  if (labeled) return labeled.slice("**Legenda**\n-# ".length);
  const compactHeader = contents.find((content) => /^(?:> )?<@\d+>\n{1,2}-# /u.test(content));
  if (compactHeader) return compactHeader.replace(/^(?:> )?<@\d+>\n{1,2}-# /u, "");
  const ownerIndex = contents.findIndex((content) => content.startsWith("> -# <@"));
  return ownerIndex >= 0 ? contents[ownerIndex + 1] ?? "" : "";
}

async function refreshGalleryPost(messageId: string, client: Client, post: GalleryPost): Promise<void> {
  const channel = await client.channels.fetch(config.galleryChannelId).catch(() => null);
  if (!channel?.isTextBased()) return;
  const message = await channel.messages.fetch(messageId).catch(() => null);
  if (message) await message.edit({ components: componentsWithGalleryButtons(message, post) });
}

export async function refreshGalleryButtons(client: Client): Promise<void> {
  const channel = await client.channels.fetch(config.galleryChannelId).catch(() => null);
  if (!channel?.isTextBased() || !channel.isSendable()) return;
  const guild = config.guildId ? await client.guilds.fetch(config.guildId).catch(() => null) : null;
  let refreshed = 0;
  for (const [messageId, storedPost] of await listGalleryPosts()) {
    const post = await removeDepartedGalleryLikes(messageId, storedPost, guild);
    const message = await channel.messages.fetch(messageId).catch(() => null);
    if (!message) continue;
    const imageUrl = message.embeds[0]?.image?.url ?? message.attachments.first()?.url;
    if (imageUrl) {
      const caption = message.embeds[0]?.description?.replace(/^###\s*/, "") ?? galleryCaptionFromMessage(message);
      await message.edit({ embeds: [], components: galleryPostComponents(post.ownerId, imageUrl, caption, post), flags: ["IsComponentsV2"] }).catch((error) => console.error(`[GALERIA] Falha ao migrar a publicação ${messageId}:`, error));
    } else await message.edit({ components: componentsWithGalleryButtons(message, post) }).catch((error) => console.error(`[GALERIA] Falha ao atualizar os botões de ${messageId}:`, error));
    refreshed += 1;
  }
  console.log(`[GALERIA] Botões sincronizados em ${refreshed} publicações.`);
}

async function announceGalleryPhoto(post: Message<true>, authorId: string): Promise<void> {
  const channelId = config.prismaAi.generalChannelId;
  if (!channelId || channelId === post.channelId) return;
  const channel = await post.guild.channels.fetch(channelId);
  if (!channel?.isSendable()) return;
  const announcement = photoAnnouncements[Math.floor(Math.random() * photoAnnouncements.length)];
  await channel.send({
    content: `**<@${authorId}>** ${announcement} **[ver publicação](<${post.url}>)** 📸`,
    allowedMentions: { parse: [], users: [authorId] },
  });
}

export async function handleGalleryMessage(message: Message): Promise<boolean> {
  if (!message.inGuild() || message.channelId !== config.galleryChannelId) return false;
  const media = message.attachments.find((attachment) => attachment.contentType?.startsWith("image/") || attachment.contentType?.startsWith("video/"));
  if (!media) return false;
  try {
    const response = await fetch(media.url);
    if (!response.ok) throw new Error(`Não foi possível baixar a imagem (${response.status}).`);
    const original = Buffer.from(await response.arrayBuffer());
    const isVideo = media.contentType?.startsWith("video/") ?? false;
    const prepared = isVideo ? null : await prepareGalleryImage(original);
    const originalExtension = media.name?.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() || "mp4";
    const filename = isVideo
      ? `video-${message.author.id}.${originalExtension}`
      : `foto-${message.author.id}.${prepared!.extension}`;
    const caption = message.content.trim();
    const galleryPost: GalleryPost = { ownerId: message.author.id, likes: [], comments: [] };
    const post = await message.channel.send({ files: [new AttachmentBuilder(prepared?.data ?? original, { name: filename })], components: galleryPostComponents(message.author.id, `attachment://${filename}`, caption, galleryPost), flags: ["IsComponentsV2"] });
    await createGalleryPost(post.id, message.author.id);
    await message.delete().catch(() => undefined);
    console.log(`[GALERIA] Foto publicada por ${message.author.tag} (${post.id}).`);
    if (!isVideo) await announceGalleryPhoto(post, message.author.id).catch((error) => {
      console.error(`[GALERIA] Falha ao anunciar a foto ${post.id} no canal geral:`, error);
    });
  } catch (error) {
    console.error("[GALERIA] Falha ao processar imagem:", error);
    const warning = await message.reply("Não consegui processar essa mídia. Tente enviar uma imagem ou vídeo em um formato suportado e menor.").catch(() => null);
    if (warning) setTimeout(() => warning.delete().catch(() => undefined), 10_000);
  }
  return true;
}

export async function handleGalleryInteraction(interaction: Interaction): Promise<boolean> {
  if (!(interaction.isButton() || interaction.isModalSubmit()) || !interaction.customId.startsWith("galeria:")) return false;
  if (interaction.isModalSubmit()) {
    const [, action, messageId] = interaction.customId.split(":");
    if (!messageId) return false;
    if (action === "instagram-modal") {
      const post = await getGalleryPost(messageId);
      if (!post) { await interaction.reply({ content: "Esta publicação não está mais registrada.", flags: ["Ephemeral"] }); return true; }
      if (interaction.user.id !== post.ownerId) { await interaction.reply({ content: "Somente quem publicou a foto pode definir o Instagram.", flags: ["Ephemeral"] }); return true; }
      const instagramHandle = normalizeInstagramHandle(interaction.fields.getTextInputValue("instagram"));
      if (!instagramHandle) { await interaction.reply({ content: "Digite apenas um usuário válido do Instagram, como @prisma.ia.", flags: ["Ephemeral"] }); return true; }
      const updated = await updateGalleryInstagram(messageId, instagramHandle);
      if (!updated) { await interaction.reply({ content: "Esta publicação não está mais registrada.", flags: ["Ephemeral"] }); return true; }
      await refreshGalleryPost(messageId, interaction.client, updated).catch((error) => console.error("[GALERIA] Falha ao atualizar Instagram:", error));
      await interaction.reply({ content: "Instagram atualizado.", flags: ["Ephemeral"] });
      return true;
    }
    if (action !== "comentar-modal") return false;
    const content = interaction.fields.getTextInputValue("comentario").trim().replace(/[\r\n]+/g, " ").replace(/\s{2,}/g, " ").slice(0, GALLERY_COMMENT_MAX_LENGTH);
    if (!content) { await interaction.reply({ content: "Escreva um comentário antes de enviar.", flags: ["Ephemeral"] }); return true; }
    if (!hasCensorshipBypassRole(interaction.member) && await blockedGalleryComment(content)) {
      await interaction.reply({ content: "Esse comentário não pode ser publicado. Mantenha a conversa respeitosa.", flags: ["Ephemeral"] });
      return true;
    }
    const post = await addGalleryComment(messageId, interaction.user.id, content);
    if (!post) { await interaction.reply({ content: "Esta publicação não está mais registrada.", flags: ["Ephemeral"] }); return true; }
    await refreshGalleryPost(messageId, interaction.client, post).catch((error) => console.error("[GALERIA] Falha ao atualizar comentários:", error));
    await interaction.reply({ content: "Comentário adicionado.", flags: ["Ephemeral"] });
    return true;
  }
  const [, action, targetMessageId, rawLikesPage, rawCommentsPage] = interaction.customId.split(":");
  if (action === "excluir-cancel" && targetMessageId) {
    await interaction.update({ components: deleteConfirmationComponents(targetMessageId, "cancelled") });
    deletePrivateReplyAfter(interaction);
    return true;
  }
  if (action === "excluir-confirm" && targetMessageId) {
    const targetPost = await getGalleryPost(targetMessageId);
    if (!targetPost || interaction.user.id !== targetPost.ownerId) {
      await interaction.update({ components: [{ type: ComponentType.Container, accent_color: 0xed4245, components: [{ type: ComponentType.TextDisplay, content: "## Não foi possível apagar\nEssa publicação não existe mais ou não pertence a você." }] }] });
      return true;
    }
    const channel = await interaction.client.channels.fetch(config.galleryChannelId).catch(() => null);
    const publication = channel?.isTextBased() ? await channel.messages.fetch(targetMessageId).catch(() => null) : null;
    await deleteGalleryPost(targetMessageId);
    await publication?.delete().catch((error) => console.error("[GALERIA] Falha ao apagar publicação:", error));
    await interaction.update({ components: deleteConfirmationComponents(targetMessageId, "confirmed") });
    deletePrivateReplyAfter(interaction);
    return true;
  }
  if (action === "detalhes-pagina" && targetMessageId) {
    const storedPost = await getGalleryPost(targetMessageId);
    if (!storedPost) { await interaction.reply({ content: "Esta publicação não está mais registrada.", flags: ["Ephemeral"] }); return true; }
    const targetPost = await removeDepartedGalleryLikes(targetMessageId, storedPost, interaction.guild);
    await interaction.update({ components: galleryDetailsComponents(targetPost, targetMessageId, Number(rawLikesPage) || 0, Number(rawCommentsPage) || 0) });
    return true;
  }
  const post = await getGalleryPost(interaction.message.id);
  if (!post) { await interaction.reply({ content: "Esta publicação não está mais registrada.", flags: ["Ephemeral"] }); return true; }
  if (action === "curtir") {
    const result = await toggleGalleryLike(interaction.message.id, interaction.user.id);
    if (result.post) await interaction.update({ components: componentsWithGalleryButtons(interaction.message, result.post) });
    else await interaction.reply({ content: "Esta publicação não está mais registrada.", flags: ["Ephemeral"] });
  } else if (action === "comentar") {
    const modal = new ModalBuilder().setCustomId(`galeria:comentar-modal:${interaction.message.id}`).setTitle("Comentar na foto").addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(new TextInputBuilder().setCustomId("comentario").setLabel(`Comentário (até ${GALLERY_COMMENT_MAX_LENGTH} caracteres)`).setStyle(TextInputStyle.Paragraph).setMaxLength(GALLERY_COMMENT_MAX_LENGTH).setRequired(true)));
    await interaction.showModal(modal);
  } else if (action === "instagram") {
    if (interaction.user.id === post.ownerId) {
      const modal = new ModalBuilder().setCustomId(`galeria:instagram-modal:${interaction.message.id}`).setTitle("Instagram da foto")
        .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(new TextInputBuilder().setCustomId("instagram").setLabel("Seu @ do Instagram").setStyle(TextInputStyle.Short).setPlaceholder("@seuusuario").setValue(post.instagramHandle ? `@${post.instagramHandle}` : "").setMaxLength(31).setRequired(true)));
      await interaction.showModal(modal);
    } else if (post.instagramHandle) {
      await interaction.reply({ content: "Instagram da pessoa que publicou a foto:", components: [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setLabel(`@${post.instagramHandle}`).setURL(`https://www.instagram.com/${post.instagramHandle}`).setStyle(ButtonStyle.Link))], flags: ["Ephemeral"] });
    } else await interaction.reply({ content: "A pessoa que publicou esta foto ainda não informou o Instagram.", flags: ["Ephemeral"] });
  } else if (action === "detalhes") {
    const cleanedPost = await removeDepartedGalleryLikes(interaction.message.id, post, interaction.guild);
    if (cleanedPost.likes.length !== post.likes.length) await refreshGalleryPost(interaction.message.id, interaction.client, cleanedPost).catch((error) => console.error("[GALERIA] Falha ao atualizar curtidas removidas:", error));
    await interaction.reply({ components: galleryDetailsComponents(cleanedPost, interaction.message.id), flags: ["Ephemeral", "IsComponentsV2"], allowedMentions: { parse: [] } });
  } else if (action === "excluir") {
    if (interaction.user.id !== post.ownerId) { await interaction.reply({ content: "Somente quem publicou a foto pode excluir a publicação.", flags: ["Ephemeral"] }); return true; }
    await interaction.reply({ components: deleteConfirmationComponents(interaction.message.id), flags: ["Ephemeral", "IsComponentsV2"] });
  }
  return true;
}
