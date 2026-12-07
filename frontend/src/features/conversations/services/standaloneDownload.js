// iOS Home Screen web apps may replace the whole app with an uncloseable
// download preview. Prepare the original for the OS share sheet instead.
// Bound the download even for streamed ZIP responses without Content-Length.
export const IOS_SHARE_LIMIT = 64 * 1024 * 1024;
const tooLarge = () => new Error("Файл больше 64 МиБ. Откройте этот чат в Safari для скачивания.");

export async function readShareFile(url, fileName, signal, limit = IOS_SHARE_LIMIT, onProgress) {
  const response = await fetch(url, { credentials: "same-origin", signal });
  if (!response.ok || !/^attachment(?:;|$)/i.test(response.headers.get("content-disposition") || "")) {
    await response.body?.cancel();
    throw new Error("Не удалось получить оригинал. Повторите попытку или откройте чат в Safari.");
  }
  const length = Number(response.headers.get("content-length"));
  const encoding = response.headers.get("content-encoding");
  const total = Number.isSafeInteger(length) && length > 0 &&
    (!encoding || encoding === "identity") ? length : null;
  if (total !== null && total > limit) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Не удалось подготовить файл. Откройте чат в Safari.");
  const parts = [];
  let size = 0;
  try {
    onProgress?.(0, total);
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw tooLarge();
      }
      parts.push(value);
      onProgress?.(size, total);
    }
    return new File(parts, fileName, {
      type: (response.headers.get("content-type") || "application/octet-stream").split(";")[0],
    });
  } finally {
    reader.releaseLock();
  }
}
