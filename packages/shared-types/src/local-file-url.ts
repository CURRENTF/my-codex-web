export function parseLocalFileUrl(value: string): { path: string; line?: number } | undefined {
  if (!/^file:\/\/(?:localhost)?\/(?!\/)/i.test(value)) return undefined;
  try {
    const url = new URL(value);
    const path = decodeURIComponent(url.pathname);
    if (path.startsWith("//") || path.includes("\0")) return undefined;
    const line = Number(/^#L(\d+)(?:-L?\d+)?$/i.exec(url.hash)?.[1]);
    return Number.isSafeInteger(line) && line > 0 ? { path, line } : { path };
  } catch {
    return undefined;
  }
}
