type ResponseWithWebCitations = {
  output?: Array<{
    type?: unknown;
    content?: Array<{
      type?: unknown;
      annotations?: Array<{ type?: unknown; title?: unknown; url?: unknown }>;
    }>;
  }>;
};

const sourceIntent = /\b(?:fonte(?:s)?|link(?:s)?|refer[eê]ncia(?:s)?|de\s+onde\s+(?:tirou|vem|veio)|onde\s+viu|cita(?:r|ção|coes|ções))\b/i;

export function wantsWebSources(content: string): boolean {
  return sourceIntent.test(content);
}

function cleanTitle(value: string): string {
  return value.replace(/[\[\]\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
}

export function appendWebSources(reply: string, response: unknown): string {
  const citations = new Map<string, string>();
  const output = (response as ResponseWithWebCitations).output ?? [];
  for (const item of output) {
    if (item.type !== "message") continue;
    for (const part of item.content ?? []) {
      if (part.type !== "output_text") continue;
      for (const annotation of part.annotations ?? []) {
        if (annotation.type !== "url_citation" || typeof annotation.url !== "string") continue;
        try {
          const url = new URL(annotation.url);
          if (url.protocol !== "https:" && url.protocol !== "http:") continue;
          citations.set(url.href, cleanTitle(typeof annotation.title === "string" ? annotation.title : url.hostname));
        } catch {
          continue;
        }
      }
    }
  }

  const sources = [...citations].slice(0, 3).map(([url, title]) => `[${title || "Fonte"}](${url})`);
  if (!sources.length) return reply;
  const suffix = `\n\nFontes: ${sources.join(" • ")}`;
  return `${reply.slice(0, Math.max(1, 1_800 - suffix.length)).trim()}${suffix}`;
}
