// The backend deliberately renders one document at a time. Match that capacity
// rather than flooding it with requests and retries. Viewer pages take priority.
export function createPreviewQueue(limit = 1) {
  let active = 0;
  const waiting = [];
  const drain = () => {
    while (active < limit && waiting.length) {
      const job = waiting.shift();
      job.signal.removeEventListener("abort", job.cancel);
      if (job.signal.aborted) {
        job.reject(job.signal.reason);
        continue;
      }
      active++;
      Promise.resolve().then(() => {
        job.signal.throwIfAborted();
        return job.run();
      }).then(job.resolve, job.reject).finally(() => {
        active--;
        drain();
      });
    }
  };
  return (run, signal, priority = false) => new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const job = { run, signal, resolve, reject, cancel: () => {
      const index = waiting.indexOf(job);
      if (index >= 0) waiting.splice(index, 1);
      reject(signal.reason);
    } };
    signal.addEventListener("abort", job.cancel, { once: true });
    if (priority) waiting.unshift(job);
    else waiting.push(job);
    drain();
  });
}
export const schedulePreview = createPreviewQueue();

const pending = new WeakMap();
let observer;
export function observePreview(element, load) {
  if (!element || typeof IntersectionObserver !== "function") {
    void load();
    return () => {};
  }
  observer ??= new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const callback = pending.get(entry.target);
      observer.unobserve(entry.target);
      pending.delete(entry.target);
      if (callback) void callback();
    }
  }, { rootMargin: "480px 160px" });
  pending.set(element, load);
  observer.observe(element);
  return () => {
    if (pending.get(element) !== load) return;
    pending.delete(element);
    observer.unobserve(element);
  };
}
