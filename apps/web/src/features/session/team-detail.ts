import {
  isTeamSilence, TEAM_BATCH_SEPARATOR, TEAM_DIRECT_SEPARATOR, TEAM_MESSAGE_SEPARATOR,
  teamMemberName, type SessionItem, type SessionTurn, type TeamMember, type TeamMessage,
} from "@codex-web/shared-types";

type UserMessage = Extract<SessionItem, { type: "userMessage" }>;
type Entry = { text: string; name?: string; sender?: string };

function entry(m: TeamMessage): Entry {
  return m.sender === "user" ? { text: m.text } : { text: m.text, name: m.senderName ?? m.sender, sender: m.sender };
}

// Match complete saved messages before considering a new speaker. Old batches
// used bare newlines, so a quoted label alone is never enough to split them.
type LegacyMessage = { user: boolean; text: string; normalized: string };

function legacyEntries(header: string, body: string, history: LegacyMessage[]): Entry[] {
  const names = header.match(/我（用户）、(.+?)。你们/)?.[1]?.split("、") ?? [];
  function readSpeaker(raw: string): Entry {
    if (raw.startsWith("用户：")) return { text: raw.slice("用户：".length) };
    const peer = /^队友「([^」]+)」：/.exec(raw);
    const name = peer?.[1] ?? names.find(n => raw.startsWith(n + "：")) ?? raw.split("：", 1)[0]!;
    return { name, text: raw.slice(peer?.[0].length ?? name.length + 1) };
  }
  const original = readSpeaker(body);
  const result: Entry[] = [];
  let current = original;
  while (true) {
    const { name, text } = current;
    const match = history.find(m => m.user === !name && (text === m.normalized || text.startsWith(m.normalized + "\n")));
    // Direct follow-ups aren't in group history. Keep ambiguous input intact.
    if (!match) return [original];
    result.push({ name, text: match.text });
    const rest = text.slice(match.normalized.length);
    if (!rest) return result;
    current = readSpeaker(rest.slice(rest.startsWith(TEAM_MESSAGE_SEPARATOR) ? TEAM_MESSAGE_SEPARATOR.length : 1));
  }
}

function inputEntries(raw: string, history: LegacyMessage[]): Entry[] {
  const direct = raw.indexOf(TEAM_DIRECT_SEPARATOR);
  const batch = raw.indexOf(TEAM_BATCH_SEPARATOR);
  const legacy = raw.indexOf(TEAM_MESSAGE_SEPARATOR);
  const first = Math.min(...[direct, batch, legacy].filter(i => i >= 0));
  if (first === direct) return [{ text: raw.slice(direct + TEAM_DIRECT_SEPARATOR.length) }];
  if (first === legacy) return legacyEntries(raw.slice(0, legacy), raw.slice(legacy + TEAM_MESSAGE_SEPARATOR.length), history);
  if (first !== batch) return [];
  // A live turn can arrive before the refreshed delivery records. Decode a
  // single structured array, never any delimiters inside the message bodies.
  try {
    const rows = JSON.parse(raw.slice(batch + TEAM_BATCH_SEPARATOR.length));
    if (Array.isArray(rows) && rows.every(m => typeof m?.text === "string" &&
      (m.sender === "user" || (m.sender === "member" && typeof m.name === "string")))) {
      return rows.map(m => ({ text: m.text, name: m.sender === "user" ? undefined : m.name }));
    }
  } catch { /* Preserve the original input if the backend truncated it. */ }
  return [];
}

export function teamDetailTurns(turns: SessionTurn[], threadId: string, history: TeamMessage[], forkTurnId?: string, members: TeamMember[] = []): SessionTurn[] {
  const byClientId = new Map<string, Entry[]>();
  const legacy: LegacyMessage[] = [];
  for (const message of history) {
    if (!message.deliveries && message.sender !== "system") {
      // Match whitespace normalization in older member prompts.
      const normalized = message.text.replace(/[\u2028\u2029]/g, "\n").replace(/[ \t]{2,}/g, " ").replace(/^[ \t]+/gm, "").trimEnd();
      legacy.push({ user: message.sender === "user", text: message.text, normalized });
    }
    const delivery = message.deliveries?.find(d => d.threadId === threadId);
    if (!delivery?.clientId) continue;
    const batch = byClientId.get(delivery.clientId) ?? [];
    batch.push(entry(message));
    byClientId.set(delivery.clientId, batch);
  }
  legacy.sort((a, b) => b.normalized.length - a.normalized.length);
  function displayItems(item: SessionItem): SessionItem[] {
    if (item.type !== "userMessage") return [item];
    const part = item.content.find(p => p.text?.startsWith("[Team] "));
    if (!part?.text) return [item];
    const entries = byClientId.get(item.clientId ?? item.id) ?? inputEntries(part.text, legacy);
    if (!entries.length) return [item];
    return entries.map(({ text, name, sender }, index): UserMessage => {
      // Prefer the sender ID across renames. Older prompts only carried names.
      const memberIndex = members.findIndex(m => sender ? m.threadId === sender : teamMemberName(m) === name);
      return {
        ...item,
        id: index ? `${item.id}:team:${index}` : item.id,
        teamSource: name ? { kind: "member", name, memberIndex: memberIndex < 0 ? undefined : memberIndex } : { kind: "user" },
        content: index ? [{ ...part, text }] : item.content.map(p => p === part ? { ...p, text } : p),
      };
    });
  }
  const boundary = forkTurnId ? turns.findIndex(t => t.id === forkTurnId) : -1;
  return turns.flatMap((turn, index) => {
    if (index <= boundary) return [turn];
    const items = turn.items.flatMap(displayItems);
    // Drop only the empty exchanges generated by the old silence feedback loop.
    if (turn.status === "completed" && !turn.errors?.length && items.some(i => i.type === "userMessage") && items.every(i =>
      i.type === "userMessage" ? i.teamSource?.kind === "member" && isTeamSilence(i.content[0]?.text ?? "")
        : i.type === "agentMessage" && isTeamSilence(i.text))) return [];
    return [{ ...turn, items }];
  });
}
