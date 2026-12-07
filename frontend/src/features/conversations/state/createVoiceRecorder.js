import { createSignal, createEffect } from "solid-js";

const formats = [
  ["audio/mp4", "m4a"],
  ["audio/webm", "webm"],
  ["audio/ogg", "ogg"],
  ["audio/wav", "wav"],
];
const baseType = type => (type || "").split(";", 1)[0].trim().toLowerCase();
const stopTracks = stream => stream?.getTracks().forEach(track => track.stop());

export function createVoiceRecorder(options) {
  const [phase, setPhase] = createSignal("idle");
  const [seconds, setSeconds] = createSignal(0);
  let current = null;
  const busy = () => phase() !== "idle";
  const valid = session => current === session && session.scope === options.scope();
  function release(session) {
    clearInterval(session.timer);
    if (session.recorder) {
      session.recorder.ondataavailable = null;
      session.recorder.onstop = null;
      session.recorder.onerror = null;
      if (session.recorder.state !== "inactive") {
        try { session.recorder.stop(); } catch {}
      }
    }
    stopTracks(session.stream);
  }
  function cancel() {
    const session = current;
    current = null;
    if (session) release(session);
    setPhase("idle");
    setSeconds(0);
  }
  function fail(session, message) {
    if (current !== session) return;
    const active = valid(session);
    cancel();
    if (active) options.onError(message);
  }
  function stop() {
    const session = current;
    if (!session || phase() !== "recording") return;
    setPhase("stopping");
    clearInterval(session.timer);
    try {
      if (session.recorder.state !== "inactive") session.recorder.stop();
    } catch { fail(session, "Не удалось завершить запись аудио"); }
  }
  async function start() {
    if (current || !options.scope()) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder !== "function") {
      options.onError("Запись аудио недоступна в этом браузере. Откройте сайт через HTTPS.");
      return;
    }
    const session = { scope: options.scope(), chunks: [], bytes: 0 };
    current = session;
    setPhase("requesting");
    setSeconds(0);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      if (!valid(session)) { stopTracks(stream); if (current === session) cancel(); return; }
      session.stream = stream;
      const chosen = formats.find(([mime]) => MediaRecorder.isTypeSupported?.(mime));
      const recorder = session.recorder = new MediaRecorder(stream, chosen ? { mimeType: chosen[0] } : undefined);
      recorder.ondataavailable = event => {
        if (!valid(session) || !event.data.size) return;
        session.bytes += event.data.size;
        const max = options.maxBytes();
        if (max && session.bytes > max) {
          fail(session, "Запись превышает допустимый размер вложения");
          return;
        }
        session.chunks.push(event.data);
      };
      recorder.onerror = () => fail(session, "Не удалось записать аудио");
      recorder.onstop = () => {
        if (!valid(session)) { if (current === session) cancel(); return; }
        const mime = baseType(recorder.mimeType || session.chunks[0]?.type || chosen?.[0]);
        const format = formats.find(([type]) => type === mime);
        const blob = new Blob(session.chunks, { type: mime });
        cancel();
        if (!format || !blob.size) {
          options.onError("Не удалось сохранить аудио: пустая запись или неподдерживаемый формат");
          return;
        }
        const filename = "Аудиозапись-" + new Date().toISOString().replace(/[:.]/g, "-") + "." + format[1];
        options.onFile(new File([blob], filename, { type: mime }));
      };
      recorder.start(1000);
      setPhase("recording");
      const started = performance.now();
      session.timer = setInterval(() => setSeconds(Math.floor((performance.now() - started) / 1000)), 250);
    } catch (error) {
      fail(session, error?.name === "NotAllowedError" || error?.name === "SecurityError"
        ? "Разрешите доступ к микрофону в настройках браузера"
        : error?.name === "NotFoundError" ? "Микрофон не найден" : "Не удалось начать запись аудио");
    }
  }
  // Cancel even an unresolved permission prompt when changing chat or unmounting.
  createEffect(() => options.scope(), () => () => cancel());
  return { phase, seconds, busy, start, stop, cancel };
}
