// Node 22 supports matching complete emoji sequences with the v flag.
const emojiWithSpacing = new RegExp(String.raw` *(\p{RGI_Emoji}|<a?:\w+:\d+>)`, "gv");

export function placeEmojisAtSentenceEnd(reply: string): string {
  const parts = reply.split(/(```[\s\S]*?```|`[^`\n]*`|https?:\/\/[^\s<>]+|(?<=[.!?…])[^\S\r\n]+|\r?\n)/u);
  let output = "";
  let sentence = "";
  let emojis: string[] = [];
  const finishSentence = () => emojis.length
    ? [sentence.trim(), ...emojis].filter(Boolean).join(" ")
    : sentence;

  for (const [index, part] of parts.entries()) {
    if (index % 2 === 0) {
      sentence += part.replace(emojiWithSpacing, (match, emoji: string, offset: number) => {
        emojis.push(emoji);
        const next = part[offset + match.length] ?? "";
        return /[\p{L}\p{N}<]/u.test(next) ? " " : "";
      });
    } else if (/^\s+$/.test(part)) {
      output += finishSentence() + part;
      sentence = "";
      emojis = [];
    } else {
      sentence += part;
    }
  }
  return output + finishSentence();
}
