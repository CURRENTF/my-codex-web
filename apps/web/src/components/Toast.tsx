import { useEffect, useState, type ReactNode } from "react";

export function Toast({ eventId, children, durationMs = 4000 }: {
  eventId: string | null;
  children: ReactNode;
  durationMs?: number;
}) {
  const [dismissedId, setDismissedId] = useState<string | null>(null);
  const visible = eventId !== null && eventId !== dismissedId;

  useEffect(() => {
    if (!visible) return;
    const timer = window.setTimeout(() => setDismissedId(eventId), durationMs);
    return () => window.clearTimeout(timer);
  }, [eventId, visible, durationMs]);

  return visible ? <div key={eventId} role="status" className="toast" style={{ animationDuration: `${durationMs}ms` }}>{children}</div> : null;
}
