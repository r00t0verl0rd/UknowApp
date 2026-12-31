import { createEffect, onCleanup } from "solid-js";

// Text keeps its single line. When it is wider than the line, the font shrinks
// proportionally until the whole text fits; nothing is clipped.
export default function FitText(options) {
  let box, content;
  const fit = () => {
    if (!box || !content) return;
    content.style.fontSize = "";
    const available = box.clientWidth;
    const natural = content.scrollWidth;
    // Layout that must not depend on the fitted size reads this natural width.
    content.dataset.naturalWidth = natural;
    if (available && natural > available) {
      const base = parseFloat(getComputedStyle(content).fontSize);
      content.style.fontSize = (base * available / natural) + "px";
    }
  };
  createEffect(() => options.text, () => {
    fit();
    // Font changes must not run inside ResizeObserver delivery, or they re-trigger observers in the same pass.
    let frame = 0;
    const refit = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    };
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(refit) : null;
    observer?.observe(box);
    document.fonts?.ready.then(fit);
    onCleanup(() => {
      observer?.disconnect();
      cancelAnimationFrame(frame);
    });
  });
  return (
    <span class={"fit-text" + (options.class ? " " + options.class : "")} ref={element => { box = element; }}
      title={options.text} aria-label={options.text}>
      <span class="fit-text-content" ref={element => { content = element; }}>{options.children}</span>
    </span>
  );
}
