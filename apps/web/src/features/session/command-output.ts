import { mergeStreamingText } from "@codex-web/shared-types";
import type { SessionTurn } from "@codex-web/shared-types";

export interface CommandResultDisplay {
  label: string;
  tone: "ok" | "running" | "bad" | "interrupted";
}

export function commandResultDisplay(
  status: string,
  exitCode: number | null,
  turnStatus: SessionTurn["status"],
): CommandResultDisplay {
  if (exitCode === null) {
    return {
      label: status,
      tone: status === "inProgress" ? "running" : status === "failed" ? "bad" : "interrupted",
    };
  }
  if (turnStatus === "interrupted" && status === "completed") {
    return { label: `Turn 已中断 · exit ${exitCode}`, tone: exitCode === 0 ? "interrupted" : "bad" };
  }
  if (turnStatus === "failed" && status === "completed") {
    return { label: `Turn 失败 · exit ${exitCode}`, tone: "bad" };
  }
  return { label: `exit ${exitCode}`, tone: exitCode === 0 ? "ok" : "bad" };
}

export function commandOutputText(
  aggregatedOutput: string | null,
  liveDelta: string | undefined,
  expanded: boolean,
): string {
  const output = mergeStreamingText(aggregatedOutput, liveDelta);
  let end = output.length;
  while (end && output[end - 1] === "\n") end--;
  if (expanded) return output.slice(0, end);
  // A preview only needs the tail, even when a command streams a large log.
  let start = end;
  for (let line = 0; line < 3; line++) {
    start = start > 0 ? output.lastIndexOf("\n", start - 1) : -1;
    if (start < 0) return output.slice(0, end);
  }
  return output.slice(start + 1, end);
}
