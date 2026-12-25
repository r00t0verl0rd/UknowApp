import { panelEventsConnected, subscribePanelEvents } from "./panelEventStream.js";

// Coalesce bursts and recover after reconnect or when a hidden tab returns.
export function subscribePanelInvalidation(eventKey, refresh, fallbackMs) {
  let timer;
  let fallback;
  const invalidate = () => {
    if (document.hidden || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!document.hidden) refresh();
    }, 50);
  };
  const stopFallback = () => {
    clearInterval(fallback);
    fallback = undefined;
  };
  const startFallback = () => {
    if (fallback === undefined) fallback = setInterval(invalidate, fallbackMs);
  };
  const unsubscribe = subscribePanelEvents((event) => {
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    if (payload[eventKey] || payload.resync) invalidate();
  }, () => {
    stopFallback();
    invalidate();
  }, startFallback, { notifyIfConnected: false });
  if (!panelEventsConnected()) startFallback();
  document.addEventListener("visibilitychange", invalidate);
  return {
    invalidate,
    dispose() {
      clearTimeout(timer);
      stopFallback();
      document.removeEventListener("visibilitychange", invalidate);
      unsubscribe?.();
    },
  };
}
