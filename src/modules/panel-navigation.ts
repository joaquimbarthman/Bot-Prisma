import { ButtonBuilder, ButtonStyle, ComponentType, type APIContainerComponent } from "discord.js";
import { previousPageEmoji } from "../emoji-manager.js";

export const panelsBackButtonId = "panels:back";

export function backToPanelsMenu(): APIContainerComponent {
  return {
    type: ComponentType.Container,
    components: [{
      type: ComponentType.Section,
      components: [{ type: ComponentType.TextDisplay, content: "**Voltar ao menu de painéis**\n-# Retorne ao menu para escolher outro painel." }],
      accessory: new ButtonBuilder().setCustomId(panelsBackButtonId).setLabel("Voltar")
        .setEmoji(previousPageEmoji() ?? "↩️").setStyle(ButtonStyle.Secondary).toJSON(),
    }],
  };
}
