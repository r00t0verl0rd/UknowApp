import { subscribePanelInvalidation } from "../../shared/services/panelInvalidation.js";

export function subscribeScheduleUpdates(refresh) {
  return subscribePanelInvalidation("schedule_changed", refresh, 30_000);
}

export function scheduleCounterRefresh(timestamp, serverNow, refresh) {
  if (!Number.isFinite(timestamp) || !Number.isFinite(serverNow)) return;
  // Use the server's clock reference so a skewed device clock cannot trigger
  // a tight refresh loop after the actual boundary has passed.
  const delay = Math.max(0, (timestamp - serverNow) * 1000 + 100);
  // A 30-day quota can outlast the browser timer. Refresh once to re-arm the remainder.
  return setTimeout(refresh, Math.min(delay, 2_147_483_647));
}
