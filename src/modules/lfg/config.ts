export const LFG_GAMES = {
  fortnite: { name: "Fortnite", roleId: "1538650428189712414", pattern: /\b(?:fortnite|fortnaite)\b/i, fallback: "🏗️" },
  genshin_impact: { name: "Genshin Impact", roleId: "1542852349310144562", pattern: /\bgenshin\b/i, fallback: "✨" },
  valorant: { name: "Valorant", roleId: "1538650013033566328", pattern: /\b(?:valorant|vava)\b/i, fallback: "🎯" },
  roblox: { name: "Roblox", roleId: "1538650640086204456", pattern: /\broblox\b/i, fallback: "🟥" },
  overwatch: { name: "Overwatch", roleId: "1538650794989985842", pattern: /\b(?:overwatch|ow2)\b/i, fallback: "🛡️" },
  league_of_legends: { name: "League of Legends", roleId: "1538651122749939752", pattern: /\b(?:league\s+of\s+legends|lolzinho|lol)\b/i, fallback: "⚔️" },
  minecraft: { name: "Minecraft", roleId: "1538651346385764454", pattern: /\b(?:minecraft|mine)\b/i, fallback: "⛏️" },
  marvel_rivals: { name: "Marvel Rivals", roleId: "1538651862985867414", pattern: /\b(?:marvel\s+rivals|rivals)\b/i, fallback: "⚡" },
  dead_by_daylight: { name: "Dead by Daylight", roleId: "1538652466894213182", pattern: /\b(?:dead\s+by\s+daylight|dbd)\b/i, fallback: "🔪" },
} as const;

export type LfgGameKey = keyof typeof LFG_GAMES;
