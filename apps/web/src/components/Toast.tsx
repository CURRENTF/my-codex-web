import { useEffect, useState, type ReactNode } from "react";

export function Toast({ onceKey, children, durationMs = 4000 }: {
  onceKey: string;
  children: ReactNode;
  durationMs?: number;
}) {
  const storageKey = `codex-web:toast:${onceKey}`;
  const [visible, setVisible] = useState(() => !sessionStorage.getItem(storageKey));

  useEffect(() => {
    if (!visible) return;
    // Record the first display even when the task finishes before the timeout.
    sessionStorage.setItem(storageKey, "1");
    const timer = window.setTimeout(() => setVisible(false), durationMs);
    return () => window.clearTimeout(timer);
  }, [storageKey, visible, durationMs]);

  return visible ? <div role="status" className="toast" style={{ animationDuration: `${durationMs}ms` }}>{children}</div> : null;
}
