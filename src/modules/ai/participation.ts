const followUpWindowMs = 75_000;
export const openTopics = new Map<string, { channelId: string; text: string; at: number }>();

export function clearOpenTopicsForUser(userId: string, subject?: (text: string) => boolean): boolean {
  let removed = false;
  for (const [key, topic] of openTopics) {
    if ((key === userId || key.endsWith(`:${userId}`)) && (!subject || subject(topic.text))) {
      openTopics.delete(key);
      removed = true;
    }
  }
  return removed;
}

export function callsPrisma(content: string): boolean {
  return /(?<![\p{L}\p{M}\p{N}_])prisma(?![\p{L}\p{M}\p{N}_])/iu.test(content);
}

export function invitesEveryoneReply(content: string): boolean {
  const body = content.replace(/@everyone\b/gi, "").trim();
  return /\?|\b(?:algu[eé]m|vcs|voc[eê]s)\s+(?:tem|sabe|topa|quer|recomenda|conhece|acha|pode)\b/iu.test(body);
}

export function isPrismaFollowUp(content: string, replyAt: number, messageAt: number): boolean {
  if (messageAt < replyAt || messageAt - replyAt > followUpWindowMs) return false;
  return /^(?:(?:s[eé]rio|pq|por qu[eê]|como assim|e vc|e tu|at[eé] se|mesmo se|mas e|d[aá] pra|da para)\b|e (?:quando|se|isso|essa|esse|aquel[ae])\b|(?:consegui|deu certo|deu ruim)\b|(?:na real|eu tava falando|eu falei d[oa])\b)/iu.test(content.trim());
}

export function openTopicFromMessage(content: string): string | undefined {
  return content.match(/\b(?:vou|pretendo)\s+((?:testar|jogar|assistir|ver|ler|terminar)\s+[^.!?\n]{3,85})/iu)?.[1]?.trim();
}

export function isSeriousConversation(content: string): boolean {
  return /\b(?:luto|morreu|falecimento|ass[eé]dio|suic[ií]dio|t[oô] mal|n[aã]o t[oô] bem|n t[oô] bem|papo s[eé]rio|pega leve|sem zoeira)\b/iu.test(content);
}
