// iOS Home Screen web apps may replace the whole app with an uncloseable
// download preview. Prepare the original for the OS share sheet instead.
// Report bytes received even for streamed ZIP responses without Content-Length.
export async function readShareFile(url, fileName, signal, onProgress) {
  const response = await fetch(url, { credentials: "same-origin", signal });
  if (!response.ok || !/^attachment(?:;|$)/i.test(response.headers.get("content-disposition") || "")) {
    await response.body?.cancel();
    throw new Error("Не удалось получить оригинал. Повторите попытку или откройте чат в Safari.");
  }
  const length = Number(response.headers.get("content-length"));
  const encoding = response.headers.get("content-encoding");
  const total = Number.isSafeInteger(length) && length > 0 &&
    (!encoding || encoding === "identity") ? length : null;
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Не удалось подготовить файл. Откройте чат в Safari.");
  const parts = [];
  let size = 0;
  let reported = 0;
  let nextReport = total ? Math.ceil(total / 100) : Infinity;
  try {
    onProgress?.(0, total);
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      parts.push(value);
      if (size >= nextReport) {
        onProgress?.(size, total);
        reported = size;
        nextReport = size >= total ? Infinity : Math.ceil((Math.floor(size / total * 100) + 1) * total / 100);
      }
    }
    if (size !== reported) onProgress?.(size, total);
    return new File(parts, fileName, {
      type: (response.headers.get("content-type") || "application/octet-stream").split(";")[0],
    });
  } finally {
    reader.releaseLock();
  }
}
