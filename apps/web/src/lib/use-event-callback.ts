import { useCallback, useLayoutEffect, useRef } from "react";

// Memoized rows keep the same click handler while it follows the current pane
// and mutation state. Only call it from events, never during render.
export function useEventCallback<Args extends unknown[], Result>(handler: (...args: Args) => Result) {
  const latest = useRef(handler);
  useLayoutEffect(() => { latest.current = handler; });
  return useCallback((...args: Args) => latest.current(...args), []);
}
