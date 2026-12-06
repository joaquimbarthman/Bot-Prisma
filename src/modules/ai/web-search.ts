const webAddress = /(?:[a-z][a-z\d+.-]*:\/\/[^\s<>()\[\]"]+|(?<![\p{L}\p{N}])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+(?:xn--[a-z\d-]+|\p{L}{2,63})(?![\p{L}\p{N}-])(?::\d+)?(?:[/?#][^\s<>()\[\]"]*)?)/giu;

export function removeWebLinks(reply: string): string {
  return reply
    .replace(/\(\s*\[[^\]\n]*(?:\]\s*\((?:[^()\n]|\([^()\n]*\))*\)?\s*\)?|\]?\s*$)/gm, "")
    .replace(/!?\[([^\]\n]*)\]\(\s*(?:[^()\n]|\([^()\n]*\))*\)?/g, "$1")
    .replace(/【[^】\n]*†[^】\n]*(?:】|$)/gm, "")
    .replace(/<?(?:mailto|tel|sms):[^\s<>()\[\]"]+>?/gi, "")
    .replace(webAddress, (address, offset: number, original: string) => {
      if (original[offset - 1] === "<" && original[offset + address.length] === ">") return "";
      return address.match(/[.,!?;:]+$/)?.[0] ?? "";
    })
    .replace(/<>|\(\s*\)|\[\s*\]/g, "")
    .replace(/^\s*fontes?:\s*$/gim, "")
    .replace(/[ \t]+([,.!?;:])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}
