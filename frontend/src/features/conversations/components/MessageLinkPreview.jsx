import { createEffect, createSignal, Show } from "solid-js";
import { apiUrl } from "../../../shared/services/api.js";

// Fetch only near the viewport. Cache completed cards in this session's server
// cache; the preview never delays sending or reading the original message.
export default function MessageLinkPreview(options) {
  let anchor;
  const [preview, setPreview] = createSignal(null);
  createEffect(() => [options.messageId, options.personal, options.href], ([id, personal, href]) => {
    setPreview(null);
    if (!href || !(Number(id) > 0)) return;
    const controller = new AbortController();
    let observer, timer;
    let attempts = 0;
    const load = async () => {
      observer?.disconnect();
      if (controller.signal.aborted) return;
      attempts++;
      try {
        const response = await fetch(apiUrl("/api/panel/" + (personal ? "personal-" : "") +
          "messages/" + id + "/link-preview"), { credentials: "include", cache: "no-store", signal: controller.signal });
        if (response.status === 503 && attempts < 5) {
          timer = setTimeout(load, 2000 + Math.random() * 500);
          return;
        }
        if (!response.ok || response.status === 204) return;
        const data = await response.json();
        // Match the exact requested URL (ignore only the fragment). The server
        // may skip a nonpublic URL; never display another site's card under it.
        const actual = new URL(data.url);
        const expected = new URL(href);
        actual.hash = expected.hash = "";
        if (!controller.signal.aborted && actual.href === expected.href &&
            (data.title || data.description || data.image)) setPreview(data);
      } catch {
        // The original clickable URL always remains usable.
      }
    };
    if (typeof IntersectionObserver === "function") {
      observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) void load();
      }, { rootMargin: "200px" });
      observer.observe(anchor);
    } else void load();
    return () => {
      observer?.disconnect();
      controller.abort();
      clearTimeout(timer);
    };
  });
  return <div ref={anchor} class="chat-link-preview-anchor">
    <Show when={preview()}>
      <a class="chat-link-preview" href={options.href} target="_blank" rel="noopener noreferrer"
        aria-label={"Открыть ссылку: " + (preview()?.title || options.href)}>
        <Show when={preview()?.site}><span class="chat-link-preview-site">{preview()?.site}</span></Show>
        <Show when={preview()?.title}><strong>{preview()?.title}</strong></Show>
        <Show when={preview()?.description}><span class="chat-link-preview-description">{preview()?.description}</span></Show>
        <Show when={preview()?.image?.startsWith("data:image/jpeg;base64,")}>
          <img src={preview()?.image} alt="" decoding="async" />
        </Show>
      </a>
    </Show>
  </div>;
}
