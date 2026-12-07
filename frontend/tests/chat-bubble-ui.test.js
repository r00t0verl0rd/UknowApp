import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { messageTextParts } from "../src/features/conversations/services/messageTextParts.js";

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
  assert.match(dialogs, /<option value=\{user\.id\}>\{user\.full_name\}<\/option>/);
  assert.doesNotMatch(dialogs, /№\{user\.id\}/);
  assert.doesNotMatch(dialogs, /\{user\.role === "teacher" \? "Учитель" : "Ученик"\}/);
});

test("video posters load near the viewport without preloading the original", () => {
  const component = readFileSync(path.join(frontend, "src/features/conversations/components/DeferredVideoPlayer.jsx"), "utf8");
  const bubble = readFileSync(path.join(frontend, "src/features/conversations/components/MessageBubble.jsx"), "utf8");
  assert.match(bubble, /<DeferredVideoPlayer/);
  assert.doesNotMatch(component, /<video\b|previewOnly/);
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
  assert.doesNotMatch(bubble, /AttachmentDownloadLink/);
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
