const API_BASE_URL = import.meta.env?.VITE_API_BASE_URL || "";

export function apiUrl(path) {
  return API_BASE_URL + path;
}

export function fetchApi(path, options = {}) {
  return fetch(apiUrl(path), { ...options, cache: "no-store", credentials: "include" });
}

export async function request(path, options = {}) {
  const headers = new Headers(options.headers);
  if (typeof options.body === "string" && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const controller = new AbortController();
  const external = options.signal;
  const abort = () => controller.abort(external.reason);
  if (external?.aborted) abort();
  else external?.addEventListener("abort", abort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 60_000);
  try {
    const response = await fetchApi(path, { ...options, headers, signal: controller.signal });
    const data = await response.json().catch(error => {
      if (controller.signal.aborted) throw error;
      return {};
    });
    return unwrapResponse(data, response.status, response.ok);
  } catch (error) {
    if (timedOut) throw new Error("Сервер не ответил вовремя. Проверьте соединение и состояние операции.");
    throw error;
  } finally {
    clearTimeout(timer);
    external?.removeEventListener("abort", abort);
  }
}

function unwrapResponse(data, status, ok) {
  if (!ok) {
    const { detail } = data;
    const isObject = detail !== null && typeof detail === "object" && !Array.isArray(detail);
    const message = Array.isArray(detail)
      ? detail.map(item => {
          const field = Array.isArray(item.loc) ? item.loc[item.loc.length - 1] : "";
          return (field ? field + ": " : "") + (item.msg || "Некорректное значение");
        }).join("; ")
      : isObject ? (detail.message || "Ошибка запроса")
      : (typeof detail === "string" ? detail : "Ошибка запроса");
    const error = new Error(message);
    error.status = status;
    if (isObject) error.code = detail.code;
    throw error;
  }
  return data;
}

/** Multipart uploads need XMLHttpRequest because fetch has no upload progress events. */
export function uploadRequest(path, body, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const started = performance.now();
    let sampleAt = started, sampleBytes = 0, speed = null;
    let lastProgressAt = started, lastBytes = 0, snapshot = { percent: null, speed: null, remaining: null, phase: "uploading" };
    let timer;
    const publish = next => {
      snapshot = next;
      onProgress?.(next);
    };
    const cleanup = () => clearInterval(timer);
    const fail = message => {
      cleanup();
      reject(new Error(message));
    };
    // Register before open/send for browser compatibility (including Safari).
    xhr.upload.addEventListener("progress", event => {
      if (snapshot.phase !== "uploading") return;
      const now = performance.now();
      lastProgressAt = now;
      lastBytes = event.loaded;
      const elapsed = now - sampleAt;
      if (elapsed >= 250) {
        const measured = Math.max(0, event.loaded - sampleBytes) * 1000 / elapsed;
        speed = speed == null ? measured : speed * .65 + measured * .35;
        sampleAt = now;
        sampleBytes = event.loaded;
      }
      const total = event.lengthComputable && event.total > 0 ? event.total : null;
      const percent = total ? Math.min(100, Math.floor(event.loaded / total * 100)) : null;
      publish({
        phase: "uploading", percent, speed,
        remaining: total && speed > 0 ? Math.max(0, Math.ceil((total - event.loaded) / speed)) : null,
      });
    });
    xhr.upload.addEventListener("load", () => {
      cleanup();
      publish({ phase: "processing", percent: 100, speed: null, remaining: null });
    });
    xhr.addEventListener("load", () => {
      cleanup();
      let data;
      try { data = JSON.parse(xhr.responseText) || {}; } catch { data = {}; }
      try {
        resolve(unwrapResponse(data, xhr.status, xhr.status >= 200 && xhr.status < 300));
      } catch (error) { reject(error); }
    });
    xhr.addEventListener("error", () => fail("Ошибка сети"));
    xhr.addEventListener("abort", () => fail("Загрузка прервана"));
    xhr.addEventListener("timeout", () => fail("Истекло время ожидания загрузки"));
    try {
      xhr.open("POST", apiUrl(path));
      xhr.withCredentials = true;
      xhr.timeout = 30 * 60 * 1000;
      publish(snapshot);
      // A stalled connection must not keep showing an outdated speed or ETA.
      timer = setInterval(() => {
        if (snapshot.phase !== "uploading" || performance.now() - lastProgressAt < 3000 || snapshot.speed === 0) return;
        speed = null;
        sampleAt = performance.now();
        sampleBytes = lastBytes;
        publish({ ...snapshot, speed: 0, remaining: null });
      }, 1000);
      xhr.send(body);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}
