// Render URLs as text and safe HTTP(S) anchors, never as raw HTML.
export function messageTextParts(text) {
  const parts = [];
  let offset = 0;
  for (const match of text.matchAll(/https?:\/\/[^\s<>"«»]+/giu)) {
    let candidate = match[0].replace(/[.,!?:;]+$/u, "");
    for (const [open, close] of [["(", ")"], ["[", "]"], ["{", "}"]]) {
      while (candidate.endsWith(close) && candidate.split(close).length > candidate.split(open).length) {
        candidate = candidate.slice(0, -1).replace(/[.,!?:;]+$/u, "");
      }
    }
    let url;
    try {
      url = new URL(candidate);
      if (!["http:", "https:"].includes(url.protocol) || !url.hostname ||
          url.username || url.password || candidate.includes("\\")) continue;
    } catch {
      continue;
    }
    if (match.index > offset) parts.push({ text: text.slice(offset, match.index) });
    parts.push({ text: candidate, href: url.href });
    offset = match.index + candidate.length;
  }
  if (offset < text.length) parts.push({ text: text.slice(offset) });
  return parts;
}
