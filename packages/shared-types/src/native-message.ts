import type { BackendId, NativeMessage } from "./protocol.js";

function visibleText(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() ? value : undefined;
  if (Array.isArray(value)) return value.map(visibleText).filter(Boolean).join("\n") || undefined;
  if (!value || typeof value !== "object") return;
  const part = value as Record<string, unknown>;
  if (part.display === false || part.hidden === true || part.isSecret === true
    || ["thinking", "reasoning", "thought"].includes(String(part.type))) return;
  return visibleText(part.text ?? part.message);
}

// Only pass conversation items or user-facing notifications, never RPC envelopes or stderr.
export function projectNativeMessage(
  source: BackendId, id: string, nativeType: string, payload: Record<string, unknown>,
): NativeMessage | null {
  if (typeof nativeType !== "string" || payload.display === false || payload.hidden === true || payload.isSecret === true
    || /auth|credential|password|secret|heartbeat|keepalive|reasoning|thought|thinking|telemetry|token_refresh/i.test(nativeType)) return null;

  const severity = String(payload.level ?? payload.severity ?? payload.notifyType ?? payload.kind ?? nativeType).toLowerCase();
  const level = /error|fatal/.test(severity) ? "error" : /warn/.test(severity) ? "warning"
    : /info|notice|notify|notification/.test(severity) || payload.role === "custom" ? "info" : "unknown";
  const text = visibleText(payload.text) ?? visibleText(payload.message) ?? visibleText(payload.content)
    ?? visibleText(payload.errorMessage) ?? visibleText(payload.error) ?? visibleText(payload.title);
  const details = JSON.stringify(payload, function (key, value) {
    if (/^(_meta|metadata|headers|env|stack|signature|thinking|reasoning|thought|encryptedContent|auth|credentials|base64)$/i.test(key)
      || /token|password|secret|credential|authorization|cookie|api[_-]?key|private[_-]?key/i.test(key)) return undefined;
    if (key === "data" && typeof value === "string" && this.mimeType) return undefined;
    if (value && typeof value === "object" && (value.isSecret || value.hidden || value.display === false
      || ["thinking", "reasoning", "thought"].includes(value.type))) return undefined;
    return value;
  }, 2);
  if (!details) return null;
  return { type: "nativeMessage", id, source, nativeType, level, text, details };
}
