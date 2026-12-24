import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { attachmentLayoutRatio, layoutAttachmentRows, layoutCompactAttachments } from "../src/features/conversations/services/attachmentLayout.js";
import { setPreviewRatio } from "../src/features/conversations/services/previewRatio.js";
import { messageTextParts } from "../src/features/conversations/services/messageTextParts.js";
import { startInlineVideo, startViewerVideo, stopActiveInlineVideo } from "../src/features/conversations/services/inlineVideo.js";

const frontend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const countBadge = readFileSync(path.join(frontend, "src/shared/components/CountBadge.jsx"), "utf8");

test("conversation count badges expose the full unread count", () => {
  assert.match(countBadge, /\{count\(\)\}/);
  assert.doesNotMatch(countBadge, /99\+/);
  assert.match(countBadge, /\$\{count\(\)\} \$\{props\.label\}/);
});

test("personal chat recipient picker contains only alphabetically sorted names", () => {
  const dialogs = readFileSync(path.join(frontend, "src/features/conversations/components/ChatDialogs.jsx"), "utf8");
  assert.match(dialogs, /\.sort\(\(a, b\) => a\.full_name\.localeCompare\(b\.full_name, "ru"/);
  assert.match(dialogs, /role="listbox"/);
  assert.match(dialogs, /role="option"/);
  assert.match(dialogs, /<span>\{user\.full_name\}<\/span>/);
  assert.doesNotMatch(dialogs, /№\{user\.id\}/);
  assert.doesNotMatch(dialogs, /\{user\.role === "teacher" \? "Учитель" : "Ученик"\}/);
});

test("video posters do not preload the original video", () => {
  const component = readFileSync(path.join(frontend, "src/features/conversations/components/DeferredVideoPlayer.jsx"), "utf8");
  const bubble = readFileSync(path.join(frontend, "src/features/conversations/components/MessageBubble.jsx"), "utf8");
  assert.match(bubble, /<DeferredVideoPlayer/);
  assert.doesNotMatch(component, /<video\b|previewOnly/);
  const inline = readFileSync(path.join(frontend, "src/features/conversations/services/inlineVideo.js"), "utf8");
  assert.match(inline, /document.createElement\("video"\)/);
  assert.match(inline, /video\.playsInline = true/);
  assert.match(inline, /video\.controls = true/);
  assert.match(inline, /video\.play\(\)/);
  assert.doesNotMatch(inline + component + bubble, /prepareInlineVideo|releaseWarmInlineVideo|observeInlineVideo|takeWarmVideo/);
  assert.match(inline, /host\.appendChild\(video\);\s*video\.src = src;/);
  assert.match(inline, /video\.removeAttribute\("src"\)/);
  assert.match(bubble, /onClick=\{playInline\}/);
  assert.match(bubble, /chat-media-open-play chat-native-file-link/);
  assert.match(bubble, /onContextMenu=\{mediaContextMenu\}/);
  assert.doesNotMatch(bubble, /<audio\b|previewOnly/);
  const queue = readFileSync(path.join(frontend, "src/features/conversations/services/previewQueue.js"), "utf8");
  assert.match(component, /observePreview\(host, load\)/);
  assert.match(queue, /new IntersectionObserver/);
  assert.match(queue, /entry\.isIntersecting/);
  assert.match(component, /await image\.decode\(\)/);
  assert.match(component, /unobserve\(\)/);
  assert.match(component, /setPoster\(objectUrl\)/);
  assert.match(component, /response\.status === 503 && attempts < 5/);
  assert.match(component, /URL\.revokeObjectURL/);
});

test("delivery popover distinguishes sender and external not-sent styling", () => {
  const bubble = readFileSync(path.join(frontend, "src/features/conversations/components/MessageBubble.jsx"), "utf8");
  const styles = readFileSync(path.join(frontend, "src/shared/styles/features/conversations.scss"), "utf8");
  assert.match(bubble, /class="delivery-state sender">Отправитель/);
  assert.match(bubble, /class="delivery-state recipient">Получатель/);
  assert.ok(bubble.indexOf('class="delivery-state recipient"') < bubble.indexOf('class={"delivery-state external " + group.state}'));
  assert.equal((bubble.match(/class=\{"delivery-state external " \+ group\.state\}/g) || []).length, 2);
  assert.match(styles, /\.message-delivery-popover \.delivery-state\.sender\s*\{\s*color:var\(--info\);\s*\}/);
  assert.match(styles, /\.message-delivery-popover \.delivery-state\.recipient\s*\{\s*color:var\(--info\);\s*\}/);
  assert.match(styles, /\.message-delivery-popover \.delivery-state\.external\.failed\s*\{\s*color:var\(--muted\);\s*\}/);
  assert.match(styles, /\.message-delivery-popover \.delivery-state\.failed\s*\{\s*color:var\(--danger\);\s*\}/);
});


test("message URLs are clickable without changing visible punctuation or whitespace", () => {
  const input = "Урок (https://wordwall.net/resource/123?a=1&b=2).\nhttp://example.org/path_(a)!";
  const parts = messageTextParts(input);
  assert.equal(parts.map(part => part.text).join(""), input);
  assert.deepEqual(parts.filter(part => part.href).map(part => part.href),
    ["https://wordwall.net/resource/123?a=1&b=2", "http://example.org/path_(a)"]);
});

test("message links only allow ordinary HTTP(S) URLs, never unsafe schemes or raw HTML", () => {
  const input = '<script>alert(1)</script> javascript:alert(1) data:text/html,hi https://user:pass@example.org/ https://';
  assert.deepEqual(messageTextParts(input), [{ text: input }]);
  const bubble = readFileSync(path.join(frontend, "src/features/conversations/components/MessageBubble.jsx"), "utf8");
  assert.match(bubble, /href=\{part\.href\} target="_blank" rel="noopener noreferrer"/);
});


test("all archived bot attachments retain a download fallback", () => {
  const bubble = readFileSync(path.join(frontend, "src/features/conversations/components/MessageBubble.jsx"), "utf8");
  assert.match(bubble, /<AttachmentDownloadLink src=\{mediaUrl\(\)\} fileName=\{fileName\(\)\} compact/);
  assert.doesNotMatch(bubble, /chat-attachment-footer/);
  assert.doesNotMatch(bubble, /chat-attachment-filename/);
  assert.match(bubble, /<ImageViewer src=\{mediaUrl\(\)\}/);
  assert.match(bubble, /<AttachmentPreview src=\{mediaUrl\(\)\}/);
  const viewer = readFileSync(path.join(frontend, "src/features/conversations/components/ImageViewer.jsx"), "utf8");
  assert.match(viewer, /<AttachmentDownload/);
  assert.match(viewer, /<MediaContent/);
  assert.match(viewer, /<DocumentContent/);
});

test("missing attachments display a neutral status rather than a broken file link", () => {
  const bubble = readFileSync(path.join(frontend, "src/features/conversations/components/MessageBubble.jsx"), "utf8");
  assert.match(bubble, /available !== false/);
  assert.match(bubble, /unavailable\(\).*Вложение недоступно/);
});

test("message deletion is silent on success and reports only errors", () => {
  const controller = readFileSync(path.join(frontend, "src/features/conversations/state/createChatsController.js"), "utf8");
  const handler = controller.slice(controller.indexOf("const confirmDeleteMessage ="), controller.indexOf("const sendAttachments ="));
  assert.ok(handler.includes("await deleteChatMessage"));
  assert.doesNotMatch(handler, /options\.notify\(/);
  assert.match(handler, /if \(messengerFailed > 0\) \{\s*options\.setError\(/);
  assert.match(handler, /catch \(error\) \{\s*options\.setError\(error\.message/);
  assert.match(handler, /actions\.setDeleteMessageCandidate\(null\)/);
});


test("justified attachment rows fill the bubble without reordering or exceeding pane width", () => {
  for (const width of [250, 320, 390, 420, 760, 840]) {
    for (const ratios of [[.56, .56, .7], [1.8, 1.8, 1.8, .7], [1.8, .7, .56, 1.4, 1.4], [1.8, .7, .56, 1.4, 1.4, 1.4, 1.4, .56], Array(13).fill(.35)]) {
      const layout = layoutAttachmentRows(ratios, width, 216, 3);
      assert.ok(layout.width <= width);
      assert.equal(layout.tiles.length, ratios.length);
      const rows = new Map();
      layout.tiles.forEach((tile, index) => {
        assert.ok(tile.width > 0 && tile.height > 0);
        assert.ok(Math.abs(tile.width / tile.height - ratios[index]) < .02);
        const row = rows.get(tile.row) || [];
        row.push(tile);
        rows.set(tile.row, row);
      });
      for (const row of rows.values()) {
        const used = row.reduce((sum, tile) => sum + tile.width, 0) + (row.length - 1) * 3;
        assert.ok(used <= layout.width + .001 && layout.width - used < 1);
        assert.ok(row.every(tile => tile.height === row[0].height));
      }
    }
  }
  assert.ok(layoutAttachmentRows([.56, .56], 840).width < 300);
});


test("mosaic geometry uses envelope dimensions and deterministic legacy fallbacks, not decoded previews", () => {
  const message = (media) => ({ content_type: media.kind, metadata: { media } });
  assert.equal(attachmentLayoutRatio(message({kind:"video", width:1080, height:1920})), .5625);
  assert.equal(attachmentLayoutRatio(message({kind:"photo", width:1920, height:1080})), 1920 / 1080);
  assert.equal(attachmentLayoutRatio(message({kind:"video_note", width:1920, height:1080})), 1);
  assert.equal(attachmentLayoutRatio(message({kind:"video"})), 1);
  assert.equal(attachmentLayoutRatio(message({kind:"document", file_name:"lesson.pdf"})), 1 / Math.SQRT2);
  assert.equal(attachmentLayoutRatio(message({kind:"photo", width:0, height:0})), 4 / 3);
  const values = new Map();
  setPreviewRatio({style:{setProperty:(name,value) => values.set(name,value)}, closest:() => { throw Error("must not access the tile"); }}, 27, 48);
  assert.deepEqual([...values], [["--preview-ratio", String(27/48)]]);
});


test("normal attachment downloads stay native; iOS standalone never navigates the chat", () => {
  const download = readFileSync(path.join(frontend, "src/features/conversations/components/AttachmentDownload.jsx"), "utf8");
  assert.match(download, /href=\{originalDownloadUrl\(options\.src\)\}/);
  assert.match(download, /download=\{options\.fileName\}/);
  assert.match(download, /if \(!iosStandalone\(\)\) return;\s*event\.preventDefault\(\)/);
  assert.match(download, /navigator\.share\(\{ files: \[file\(\)\] \}\)/);
  assert.doesNotMatch(download, /window\.open\(|location\.href\s*=/);
});


test("chat and graph share hover colors; only top-level bubbles animate paint", () => {
  const styles = name => readFileSync(path.join(frontend, "src/shared/styles", name), "utf8");
  const tokens = styles("core/tokens.scss");
  const graph = styles("core/surfaces.scss");
  const graphPanel = styles("core/admin-theme.scss");
  const chat = styles("features/conversations.scss");
  assert.match(tokens, /--graph-card-hover-bg: #30394a/);
  assert.match(tokens, /--graph-card-hover-border: #66728c/);
  assert.match(graph, /background:var\(--graph-card-hover-bg\)/);
  assert.match(graphPanel, /background:var\(--graph-panel-hover-bg\)/);
  assert.match(chat, /@property --chat-bubble-hover/);
  assert.match(chat, /\.messages > \.message:hover\s*\{\s*--chat-bubble-hover:100%;\s*border-color:var\(--graph-card-hover-border\)/);
  assert.match(chat, /\.messages > \.message\s*\{\s*transition:\s*--chat-bubble-hover var\(--graph-hover-transition\),\s*border-color var\(--graph-hover-transition\);/);
  assert.match(chat, /@media \(hover: hover\) and \(pointer: fine\)/);
  assert.match(chat, /@media \(prefers-reduced-motion: reduce\)/);
});


test("inline player owns a separate stage, without application buttons over the video", () => {
  const bubble = readFileSync(path.join(frontend, "src/features/conversations/components/MessageBubble.jsx"), "utf8");
  const styles = readFileSync(path.join(frontend, "src/shared/styles/features/conversations.scss"), "utf8");
  const inline = readFileSync(path.join(frontend, "src/features/conversations/services/inlineVideo.js"), "utf8");
  assert.doesNotMatch(bubble + styles, /chat-inline-video-(toolbar|expand|close)/);
  assert.match(bubble, /ref=\{inlineHost\} class="chat-inline-video-stage"/);
  assert.match(styles, /grid-template-rows:minmax\(0, 1fr\) auto/);
  assert.match(inline, /video\.addEventListener\("ended", notifyPaused\)/);
  assert.match(inline, /video\.removeEventListener\("ended", notifyPaused\)/);
  assert.match(styles, /> :is\(\.chat-media-open, \.chat-media-open-play\)\s*\{\s*display:none/);
  assert.match(styles, /\.chat-attachment-item\.is-inline-video-playing > \.message-content > \.message-topline\s*\{\s*visibility:hidden/);
});


test("panoramas and tall screenshots keep their full aspect ratio and bounded height", () => {
  const message = (width, height) => ({ content_type:"photo", metadata:{media:{kind:"photo",width,height}} });
  assert.equal(attachmentLayoutRatio(message(1800, 200)), 9);
  assert.equal(attachmentLayoutRatio(message(120, 1600)), .075);
  for (const width of [280, 420, 840]) {
    const ratios = [9, .075, .5625, 2.8];
    const layout = layoutAttachmentRows(ratios, width, 180, 3, 0, width < 400 ? 2 : 5);
    assert.ok(layout.width <= width);
    assert.notEqual(layout.tiles[0].row, layout.tiles[1].row, "a panorama must not compress a tall screenshot");
    layout.tiles.forEach((tile, i) => {
      assert.ok(tile.height <= 288 && tile.width <= width);
      assert.ok(Math.abs(tile.width / tile.height - ratios[i]) < .06);
    });
  }
});


test("focus outlines use a neutral palette rather than purple or selection colors", () => {
  const root = path.join(frontend, "src/shared/styles");
  const walk = dir => readdirSync(dir, { withFileTypes:true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(file) : /\.(scss|css)$/.test(file) ? [file] : [];
  });
  const tokens = readFileSync(path.join(root, "core/tokens.scss"), "utf8");
  assert.match(tokens, /--ui-focus-color: #64748b;/);
  assert.match(tokens, /--ui-focus-color: #a0aec0;/);
  for (const file of walk(root)) {
    const css = readFileSync(file, "utf8");
    assert.doesNotMatch(css, /outline:\s*\d+px solid var\(--(?:purple|ui-selected-border)\)/, file);
  }
  const icons = readFileSync(path.join(root, "components/icon-actions.scss"), "utf8");
  assert.match(icons, /\.ui-icon-button:focus-visible\s*\{[^}]*outline:2px solid var\(--ui-focus-color\);[^}]*box-shadow:none;/);
});

test("audio thumbnail uses shared lazy native playback", () => {
  const bubble = readFileSync(path.join(frontend, "src/features/conversations/components/MessageBubble.jsx"), "utf8");
  const inline = readFileSync(path.join(frontend, "src/features/conversations/services/inlineVideo.js"), "utf8");
  assert.match(inline, /document.createElement\("audio"\)/);
  assert.match(bubble, /Воспроизвести аудио:/);
  assert.match(bubble, /isAudio\(\) \? startInlineAudio : startInlineVideo/);
  assert.match(bubble, /ref=\{inlineHost\} class="chat-inline-audio-stage"/);
  assert.doesNotMatch(bubble, /<audio\b/);
});

test("small albums pack original contours tightly at phone and desktop widths", () => {
  for (const width of [250, 280, 320, 390, 430, 704, 840]) {
    for (const ratios of [[.5625,.5625,.5625], [.46,.46,.9], [.7,1.8,.56], [.05,9,.6,1.4], [.56,.56]]) {
      const layout = layoutCompactAttachments(ratios, width, 3, 200);
      assert.ok(layout.width <= width);
      assert.equal(layout.tiles.length, ratios.length);
      const rows = new Map();
      layout.tiles.forEach((tile, index) => {
        assert.ok(tile.height > 0 && tile.height <= 360);
        assert.ok(tile.width > 0 && tile.width <= width);
        assert.ok(Math.abs(tile.width / tile.height - ratios[index]) < .06);
        rows.set(tile.row, [...(rows.get(tile.row) || []), tile]);
      });
      for (const row of rows.values()) {
        const used = row.reduce((sum, tile) => sum + tile.width, 0) + (row.length - 1) * 3;
        assert.ok(used <= layout.width + 1);
        if (ratios.every(ratio => ratio >= .25 && ratio <= 4)) assert.ok(layout.width - used < 2);
      }
      if (width >= 280 && ratios.length === 3 && ratios.every(ratio => ratio === .5625)) {
        assert.equal(rows.size, 1);
        assert.ok(layout.tiles.every(tile => tile.width >= 90 && tile.height >= 160));
      }
    }
  }
});

test("single portraits expand to the header width while keeping full readable contours", () => {
  for (const width of [250, 320, 390, 840]) {
    for (const ratio of [.05, .46, .5625, 1, 1.8, 9]) {
      for (const layout of [
        layoutCompactAttachments([ratio], width, 3, 180),
        layoutAttachmentRows([ratio], width, 216, 3, 180),
      ]) {
        assert.equal(layout.tiles.length, 1);
        assert.ok(layout.width <= width && layout.width >= 180);
        const tile = layout.tiles[0];
        assert.equal(tile.width, layout.width);
        assert.ok(tile.height > 0 && tile.height <= 480);
        if (ratio >= .46) assert.ok(Math.abs(tile.width / tile.height - ratio) < .06);
        if (ratio >= .46 && ratio <= .5625) assert.ok(tile.height >= 320);
      }
    }
  }
});

test("native video survives completion and replay without resetting its source", () => {
  const previous = globalThis.document;
  const created = [];
  class NativeVideo extends EventTarget {
    constructor() { super(); this.sourceWrites = 0; this.plays = 0; this.pauses = 0; this.loads = 0; }
    set src(value) { this.sourceWrites++; this.source = value; }
    get src() { return this.source; }
    setAttribute() {}
    removeAttribute(name) { if (name === "src") this.source = ""; }
    load() { this.loads++; }
    remove() {}
    pause() { this.pauses++; }
    play() { this.plays++; return Promise.resolve(); }
  }
  const doc = new EventTarget();
  doc.hidden = false;
  doc.createElement = () => {
    const element = new NativeVideo();
    created.push(element);
    return element;
  };
  globalThis.document = doc;
  try {
    let mounted;
    const stop = startInlineVideo({ appendChild: element => {
      mounted = element;
      assert.equal(element.sourceWrites, 0, "video mounts before source assignment");
    } }, { src: "/first", fileName: "clip.mp4" });
    assert.equal(created.length, 1);
    assert.equal(mounted.sourceWrites, 1);
    assert.equal(mounted.preload, "auto");
    assert.equal(mounted.plays, 1);
    assert.equal(mounted.controls, true);
    assert.equal(mounted.disablePictureInPicture, false);
    assert.equal(mounted.playsInline, true);
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    assert.equal(mounted.pauses, 0, "native video is not paused by app visibility changes");
    doc.hidden = false;
    mounted.dispatchEvent(new Event("ended"));
    assert.equal(mounted.src, "/first", "completion preserves the loaded original");
    assert.equal(mounted.loads, 0);
    mounted.play();
    assert.equal(mounted.plays, 2);
    assert.equal(mounted.sourceWrites, 1);
    assert.equal(created.length, 1);
    stop();
    assert.equal(mounted.src, "");
    assert.equal(mounted.loads, 1);
    let viewerVideo;
    const closeViewer = startViewerVideo({ appendChild: element => {
      viewerVideo = element;
      assert.equal(element.sourceWrites, 0, "cold video mounts before setting its source");
    } }, { src: "/viewer", fileName: "clip.mp4", play: false });
    assert.equal(viewerVideo.sourceWrites, 1);
    assert.equal(viewerVideo.plays, 0);
    assert.equal(viewerVideo.controls, true);
    assert.equal(viewerVideo.playsInline, true);
    assert.equal(viewerVideo.disablePictureInPicture, false);
    assert.equal(viewerVideo.poster, "/viewer?preview=true");
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    assert.equal(viewerVideo.pauses, 0);
    viewerVideo.dispatchEvent(new Event("ended"));
    assert.equal(viewerVideo.src, "/viewer", "viewer stays open for replay");
    closeViewer();
    assert.equal(viewerVideo.src, "");
  } finally {
    stopActiveInlineVideo();
    globalThis.document = previous;
  }
});

test("iOS share preparation preserves file bytes and accepts large streaming archives", async () => {
  const { readShareFile } = await import("../src/features/conversations/services/standaloneDownload.js");
  const previous = globalThis.fetch;
  try {
    const headers = { "content-disposition": "attachment; filename=sample.zip", "content-type": "application/zip" };
    const progress = [];
    globalThis.fetch = async () => new Response(Uint8Array.of(80, 75, 5, 6), { headers: { ...headers, "content-length": "4" } });
    const file = await readShareFile("/media", "sample.zip", undefined, (received, total) => progress.push([received, total]));
    assert.deepEqual(progress, [[0, 4], [4, 4]]);
    globalThis.fetch = async () => new Response(Uint8Array.of(80, 75, 5, 6), { headers });
    const unknownProgress = [];
    await readShareFile("/media", "sample.zip", undefined, (received, total) => unknownProgress.push([received, total]));
    assert.deepEqual(unknownProgress, [[0, null], [4, null]]);
    assert.equal(file.name, "sample.zip");
    assert.equal(file.type, "application/zip");
    assert.deepEqual([...new Uint8Array(await file.arrayBuffer())], [80, 75, 5, 6]);
    // A real 65 MiB stream crosses the old threshold without truncation,
    // both when the server knows its length and when a ZIP is streamed.
    const chunk = new Uint8Array(1024 * 1024).fill(42);
    const largeSize = 65 * chunk.length;
    for (const knownLength of [true, false]) {
      let remaining = 65;
      globalThis.fetch = async () => new Response(new ReadableStream({
        pull(controller) {
          if (remaining-- > 0) controller.enqueue(chunk);
          else controller.close();
        },
      }), { headers: knownLength ? { ...headers, "content-length": String(largeSize) } : headers });
      let lastProgress;
      const large = await readShareFile("/media", "large.zip", undefined,
        (received, total) => { lastProgress = [received, total]; });
      assert.equal(large.size, largeSize);
      assert.deepEqual(lastProgress, [largeSize, knownLength ? largeSize : null]);
      assert.equal(new Uint8Array(await large.slice(-1).arrayBuffer())[0], 42);
    }
    globalThis.fetch = async () => new Response("login", { headers: { "content-type": "text/html" } });
    await assert.rejects(readShareFile("/media", "sample.zip"), /Не удалось получить оригинал/);
  } finally {
    globalThis.fetch = previous;
  }
});

test("photo lease is keyed by identity and original source, not display metadata", () => {
  const photo = readFileSync(path.join(frontend, "src/features/conversations/components/CachedChatImage.jsx"), "utf8");
  assert.match(photo, /\(\) => \[options\.cache, options\.chatKey, options\.messageId, options\.src\]/);
  assert.match(photo, /\(\) => \[options\.alt\]/);
});

test("message timestamps share a locally hosted Cyrillic font and one readable size", () => {
  const styles = readFileSync(path.join(frontend, "src/shared/styles/features/conversations.scss"), "utf8");
  const rule = styles.match(/\.message-time\s*\{([^}]+)\}/)[1];
  assert.match(rule, /font-family:"Uknow Timestamp"/);
  assert.match(rule, /font-size:10px;/);
  assert.match(rule, /font-weight:400;/);
  assert.match(rule, /font-variant-numeric:lining-nums tabular-nums;/);
  assert.match(styles, /src:url\("\/fonts\/uknow-timestamp\.woff2"\) format\("woff2"\)/);
  assert.equal(readFileSync(path.join(frontend, "public/fonts/uknow-timestamp.woff2")).subarray(0, 4).toString(), "wOF2");
  for (const component of ["ChatsPage.jsx", "components/MessageBubble.jsx"]) {
    const source = readFileSync(path.join(frontend, "src/features/conversations", component), "utf8");
    assert.match(source, /<time class="message-time">\{formatMessageTime\(/);
  }
});
