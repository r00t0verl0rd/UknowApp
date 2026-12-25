import { subscribePanelEvents } from "../../shared/services/panelEventStream.js";

export function subscribeScheduleUpdates(refresh) {
  // Both consumers fetch immediately. An already connected stream has no gap to resync.
  let timer;
  const invalidate = () => {
    if (document.hidden || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!document.hidden) refresh();
    }, 50);
  };
  const unsubscribe = subscribePanelEvents((event) => {
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    if (payload.schedule_changed || payload.resync) invalidate();
  }, invalidate, undefined, { notifyIfConnected: false });
  document.addEventListener("visibilitychange", invalidate);
  const dispose = () => {
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", invalidate);
    unsubscribe?.();
  };
  return { invalidate, dispose };
}
