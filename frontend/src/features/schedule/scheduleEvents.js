import { subscribePanelEvents } from "../../shared/services/panelEventStream.js";

export function subscribeScheduleUpdates(refresh) {
  return subscribePanelEvents((event) => {
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    if (payload.schedule_changed || payload.resync) refresh();
  }, refresh);
}
