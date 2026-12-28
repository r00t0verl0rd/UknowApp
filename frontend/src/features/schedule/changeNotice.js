export const DEFAULT_CHANGE_NOTICE_HOURS = 5;

export function noticeDuration(hours) {
  if (hours === 48 || hours === 72) return `${hours / 24} дня`;
  const unit = hours === 1 || hours === 21 ? "час" :
    [2, 3, 4, 22, 23, 24].includes(hours) ? "часа" : "часов";
  return `${hours} ${unit}`;
}

export const noticeOptions = [
  { value: 0, label: "Без лимита" },
  ...Array.from({ length: 24 }, (_, i) => ({
    value: i + 1,
    label: i === 23 ? "24 часа (1 день)" : noticeDuration(i + 1),
  })),
  { value: 48, label: "2 дня" },
  { value: 72, label: "3 дня" },
];

export const CHANGE_NOTICE_PREFIX = "Изменить запись можно не позднее чем за ";

export function changeNoticeMessage(hours) {
  return `${CHANGE_NOTICE_PREFIX}${noticeDuration(hours)} до начала.`;
}

export function isWithinChangeNotice(startsAt, now, hours) {
  return hours > 0 && Date.parse(startsAt) - now < hours * 3600_000;
}
