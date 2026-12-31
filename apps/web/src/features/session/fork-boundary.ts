import type { CodexTurn } from "../../lib/api";

export function forkBoundaryForTurn(turns: CodexTurn[], index: number): { canFork: boolean; previousCompletedTurnId: string | null } {
  const turn = turns[index];
  for (let i = index - 1; i >= 0; i--) {
    const previous = turns[i];
    if (previous?.status === "completed") return { canFork: turn?.status === "completed", previousCompletedTurnId: previous.id };
  }
  return { canFork: turn?.status === "completed", previousCompletedTurnId: null };
}

export function questionForTurn(turns: CodexTurn[], turnId: string): string {
  const turn = turns.find((candidate) => candidate.id === turnId);
  const item = turn?.items.find((candidate) => candidate.type === "userMessage") as Extract<CodexTurn["items"][number], { type: "userMessage" }> | undefined;
  return item?.content.map((part) => part.text ?? "").join("\n") ?? "";
}
