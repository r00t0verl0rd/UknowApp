export const DEFAULT_CHANGE_NOTICE_HOURS = 5;

export function noticeDuration(hours) {
  if (hours === 24) return "1 день";
  if (hours === 48 || hours === 72) return `${hours / 24} дня`;
  const unit = hours === 1 || hours === 21 ? "час" :
    [2, 3, 4, 22, 23, 24].includes(hours) ? "часа" : "часов";
  return `${hours} ${unit}`;
}

export const noticeOptions = [1, 2, 3, 4, 5, 6, 12, 24, 48, 72].map(value => ({
  value,
  label: noticeDuration(value),
}));

export function isWithinChangeNotice(startsAt, now, hours) {
  return hours > 0 && Date.parse(startsAt) - now < hours * 3600_000;
}
