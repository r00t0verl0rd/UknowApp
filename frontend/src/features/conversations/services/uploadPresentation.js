export function formatUploadSpeed(bytesPerSecond) {
  if (bytesPerSecond == null) return "—";
  if (bytesPerSecond >= 1024 ** 2) return (bytesPerSecond / 1024 ** 2).toFixed(1) + " МБ/с";
  if (bytesPerSecond >= 1024) return (bytesPerSecond / 1024).toFixed(1) + " КБ/с";
  return Math.round(bytesPerSecond) + " Б/с";
}

export function formatUploadRemaining(seconds) {
  if (seconds == null) return "—";
  const remaining = Math.max(0, Math.ceil(seconds));
  const hours = Math.floor(remaining / 3600);
  const minutes = Math.floor(remaining / 60) % 60;
  const secs = remaining % 60;
  return hours ? hours + " ч " + minutes + " мин" : minutes ? minutes + " мин " + secs + " с" : secs + " с";
}
