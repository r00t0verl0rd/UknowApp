import { subscribePanelInvalidation } from "../../shared/services/panelInvalidation.js";

export function subscribeScheduleUpdates(refresh) {
  return subscribePanelInvalidation("schedule_changed", refresh, 30_000);
}

export function scheduleCounterRefresh(timestamp, refresh) {
  if (!timestamp) return;
  const delay = Math.max(1000, timestamp * 1000 - Date.now() + 100);
  if (delay <= 2_147_483_647) return setTimeout(refresh, delay);
}
