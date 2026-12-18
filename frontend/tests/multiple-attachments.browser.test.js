import { zoomCurve } from "../src/features/conversations/services/photoZoom.js";
import { portraitPoster, inlineTestVideo } from "./fixtures/media.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "playwright";
import { preview } from "vite";

const PORT = 22309;
const HOST = "http://127.0.0.1:" + PORT;
const teacher = { id: 8, role: "teacher", full_name: "Учитель" };
const student = { id: 9, role: "student", full_name: "Ученик" };
const personal = { id: 5, type: "personal", participant: teacher, title: teacher.full_name,
  unread_count: 0, created_at: "2026-11-20T10:00:00Z" };
const participant = { id: 7, type: "conversation", teacher, student, status: "active",
  unread_count: 0, admin_unread_count: 0, message_count: 0, created_at: personal.created_at };

const file = (name, size = 8) => ({ name, mimeType: "text/plain", buffer: Buffer.alloc(size, 65) });
// Sample the rendered SVG hand, not a CSS animation object's identity.
// Compare against the document clock through full turns and UI remounts.
async function assertClockPhase(clock) {
  assert.ok(await clock.evaluate(async el => {
    const hand = el.querySelector("path");
    const samples = [];
    for (let frame = 0; frame < 5; frame++) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      const p = hand.getPointAtLength(0);
      const angle = (Math.atan2(p.x - 12, 12 - p.y) * 180 / Math.PI + 360) % 360;
      samples.push({ angle, time: performance.now() });
    }
    const error = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
    return samples.every(s => error(s.angle, (s.time % 1400) * 360 / 1400) < 25) &&
      samples.slice(1).every((s, i) => {
        const previous = samples[i];
        const expected = (s.time - previous.time) * 360 / 1400;
        const actual = (s.angle - previous.angle + 360) % 360;
        return error(actual, expected % 360) < 20 &&
          (expected >= 180 || actual < 180);
      });
  }), "the rendered hand follows one clockwise document timeline");
}

// Media seeking requires the same byte-range contract as the real file API.
async function fulfillSeekableMedia(route, body, contentType) {
  const headers = { "Accept-Ranges": "bytes", "Content-Type": contentType };
  const range = /^bytes=(\d*)-(\d*)$/.exec(route.request().headers().range || "");
  if (!range || (!range[1] && !range[2])) {
    return route.fulfill({ status: 200, headers: { ...headers, "Content-Length": String(body.length) }, body });
  }
  const start = range[1] ? Number(range[1]) : Math.max(0, body.length - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(body.length - 1, Number(range[2])) : body.length - 1;
  if (start >= body.length || end < start) {
    return route.fulfill({ status: 416, headers: { ...headers, "Content-Range": "bytes */" + body.length }, body: "" });
  }
  return route.fulfill({
    status: 206,
    headers: { ...headers, "Content-Range": "bytes " + start + "-" + end + "/" + body.length,
      "Content-Length": String(end - start + 1) },
    body: body.subarray(start, end + 1),
  });
}

const multipartField = (body, name) => body.match(new RegExp('name="' + name + '"\\r\\n\\r\\n([^\\r\\n]*)'))?.[1];

// Real browser download requests bypass Playwright's intercepted routes.
// Serve files from the same HTTP origin, rather than faking a download event.
function nativeDownloadFixture() {
  return {
    name: "native-download-fixture",
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url, HOST);
        if (!/\/api\/panel\/(?:personal-)?messages\/\d+\/media$/.test(url.pathname) ||
            url.searchParams.get("download") !== "true") return next();
        const group = url.searchParams.has("group");
        const video = url.pathname.endsWith("/508/media");
        const body = group ? Buffer.from([80,75,5,6,...Array(18).fill(0)]) :
          video ? Buffer.from([1,2,3,4]) : Buffer.from("original bytes");
        res.writeHead(200, {
          "Content-Type": group ? "application/zip" : video ? "video/mp4" : "application/octet-stream",
          "Content-Disposition": "attachment",
          "Content-Length": body.length,
          "Cache-Control": "no-store",
        });
        res.end(body);
      });
    },
  };
}

test("multiple picker and file drops send once, keep unsent files, and retry with stable IDs", { timeout: 60000 }, async () => {
  const server = await preview({ plugins: [nativeDownloadFixture()], preview: { host: "127.0.0.1", port: PORT, strictPort: true }, logLevel: "error" });
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
    for (const chat of [personal, participant]) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      try {
        await context.addInitScript(() => {
          localStorage.setItem("uknowapp-auth", "1");
          window.EventSource = class extends EventTarget { close() {} };
        });
        const page = await context.newPage();
        page.setDefaultTimeout(10000);
        const pageErrors = [];
        page.on("pageerror", error => pageErrors.push(error.message));
        const attempts = [];
        const messages = [];
        let active = 0;
        let peak = 0;
        let failed = false;
        let releaseUpload, releaseText, releaseSecondUpload;
        const uploadGate = new Promise(resolve => { releaseUpload = resolve; });
        const secondUploadGate = new Promise(resolve => { releaseSecondUpload = resolve; });
        const textGate = new Promise(resolve => { releaseText = resolve; });
        const sentTexts = [];
        const batchReleases = [];
        const batchGates = Array.from({ length: 13 }, (_, index) =>
          new Promise(resolve => { batchReleases[index] = resolve; }));
        const base = "/api/panel/" + (chat.type === "personal" ? "personal-conversations/" : "conversations/") + chat.id;
        await page.route("**/api/**", async route => {
          const req = route.request();
          const path = new URL(req.url()).pathname;
          let json = [];
          if (path === "/api/panel/me") json = {
            role: "admin", full_name: "Администратор", max_attachment_bytes: 1024,
            permissions: ["dialogs.observe", "dialogs.own", "structure.view", "users.manage"],
          };
          else if (path === "/api/panel/personal-conversations") json = [personal];
          else if (path === "/api/panel/conversations") json = [participant];
          else if (path === "/api/admin/overview") json = { teachers: [] };
          else if (path === base + "/messages" && req.method() === "POST") {
            const body = req.postDataJSON();
            sentTexts.push(body);
            if (sentTexts.length === 1) await textGate;
            json = { id: messages.length + 100, sender: "Администратор", sender_role: "admin",
              content_type: "text", text: body.text, created_at: new Date().toISOString(),
              metadata: { client_message_id: body.client_message_id }, delivery_status: "delivered" };
            messages.push(json);
            return route.fulfill({ status: 201, json });
          }
          else if (path === base + "/messages") json = messages;
          else if (path === base + "/sync") json = { messages: [], updated_messages: [],
            deleted_message_ids: [], has_more: false, summary: chat };
          else if (/\/media$/.test(path) && new URL(req.url()).searchParams.has("document_preview")) {
            return route.fulfill({ json: { lines: ["Lesson excerpt", "Second paragraph"] } });
          }
          else if (/\/media$/.test(path) && new URL(req.url()).searchParams.has("download")) {
            return route.continue();
          }
          else if (path === base + "/attachments") {
            const body = req.postDataBuffer().toString("utf8");
            const name = body.match(/filename="([^"]+)"/)?.[1];
            const id = multipartField(body, "client_message_id");
            const caption = multipartField(body, "text");
            attempts.push({ name, id, caption });
            active++;
            peak = Math.max(peak, active);
            try {
              if (name === "first.txt") await uploadGate;
              const batchIndex = /^clock-batch-(\d{2})\.txt$/.exec(name);
              if (batchIndex) await batchGates[Number(batchIndex[1])];
              if (name === "drop-a.txt" && !failed) {
                await secondUploadGate;
                failed = true;
                return await route.fulfill({ status: 503, json: { detail: "Временная ошибка" } });
              }
              const audio = /^Аудиозапись-/.test(name);
              json = { id: messages.length + 100, sender: "Администратор", sender_role: "admin",
                can_delete: true, content_type: audio ? "audio" : "document", text: caption || "",
                created_at: name === "standalone-order.txt" ? "2026-12-05T10:00:02Z" :
                  name.startsWith("batch-order-") ? "2026-12-05T10:00:01" : new Date().toISOString(),
                metadata: { client_message_id: id,
                  attachment_group: id?.startsWith("ag:") ? { id: "server-" + id.split(":")[1], index: Number(id.split(":")[2]) } : undefined,
                  media: { kind: audio ? "audio" : "document", file_name: name, mime_type: audio ? "audio/mp4" : "text/plain",
                    archive_status: "stored", file_size: 8, ...(name === "first.txt" || batchIndex ? { width: 900, height: 300 } : {}) } }, delivery_status: "delivered" };
              messages.push(json);
              return await route.fulfill({ status: 201, json });
            } finally { active--; }
          }
          await route.fulfill({ json });
        });
        await page.goto(HOST + "/dialogs");
        if (chat.type === "personal") await page.getByRole("button", { name: "Личные", exact: true }).click();
        await page.locator(".chat-item").first().click();
        const input = page.locator('.chat-composer input[type="file"]');
        const textarea = page.locator(".chat-composer textarea");
        const send = page.getByRole("button", { name: "Отправить сообщение" });
        await textarea.waitFor();
        assert.equal(await input.getAttribute("multiple"), "");
        await input.setInputFiles([file("first.txt"), file("remove.txt")]);
        await page.getByRole("button", { name: "Убрать файл remove.txt" }).click();
        const transfer = await page.evaluateHandle(() => {
          const data = new DataTransfer();
          // Match the 8-byte picker fixture and mocked upload metadata.
          data.items.add(new File(["b".repeat(8)], "drop-b.txt", { type: "text/plain" }));
          data.items.add(new File(["a".repeat(8)], "drop-a.txt", { type: "text/plain" }));
          return data;
        });
        await textarea.dispatchEvent("dragover", { dataTransfer: transfer });
        await page.locator(".chat-composer.is-file-drag").waitFor();
        await textarea.dispatchEvent("drop", { dataTransfer: transfer });
        await transfer.dispose();
        await page.locator(".chat-composer.is-file-drag").waitFor({ state: "detached" });
        assert.deepEqual(await page.locator(".selected-file-name").allTextContents(),
          ["first.txt", "drop-a.txt", "drop-b.txt"]);
        await textarea.fill("Общая подпись");
        await send.click();
        try {
          await page.locator(".composer-attachments").waitFor({ state: "detached" });
          assert.equal(await textarea.inputValue(), "");
          assert.equal(await textarea.isEditable(), true);
          assert.equal(await input.isEnabled(), true);
          await page.locator(".chat-pending-attachment").first().waitFor();
          assert.deepEqual(await page.locator(".chat-pending-attachment > span").allTextContents(),
            ["first.txt", "drop-a.txt", "drop-b.txt"]);
          assert.equal(messages.length, 0, "local attachment cards render before server confirms any upload");
          assert.equal(await page.locator(".chat-pending-attachment progress").count(), 3);
          assert.deepEqual(await page.locator(".chat-upload-size").allTextContents(), ["Размер: 8 Б", "Размер: 8 Б", "Размер: 8 Б"]);
          assert.equal(await page.locator(".chat-upload-heading").filter({ hasText: "В очереди" }).count(), 2);
          assert.equal(await page.locator(".chat-upload-heading").filter({ hasText: /Загрузка|Обработка/ }).count(), 1);
          const pendingClock = page.locator('.chat-attachment-group-heading .message-read-status[aria-label="Отправляется"] .lucide-clock-3');
          await pendingClock.waitFor();
          assert.equal(await page.locator(".message-read-status .lucide-clock-3").count(), 1);
          assert.equal(await page.locator(".chat-attachment-grid .lucide-clock-3, .sidebar .lucide-clock-3").count(), 0);
          await page.emulateMedia({ reducedMotion: "reduce" });
          await page.waitForFunction(() => {
            const hand = document.querySelector(".chat-attachment-group-heading .lucide-clock-3 > path");
            return hand && hand.getAttribute("d") === "M12 6V12H18";
          });
          await page.emulateMedia({ reducedMotion: "no-preference" });
          await assertClockPhase(pendingClock);
          await pendingClock.evaluate(async el => {
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const group = el.closest(".chat-attachment-group");
            window.batchClock = el;
            const a = el.getBoundingClientRect(), b = group.getBoundingClientRect();
            window.batchClockOffset = [a.x - b.x, a.y - b.y, a.width, a.height, b.width, b.height];
          });
          assert.equal(await page.locator(".messages > .message").count(), 1);
          assert.equal(await page.locator(".chat-attachment-group .chat-attachment-item").count(), 3);
          await page.locator(".chat-attachment-group").evaluate(el => { window.outgoingBatch = el; });
          await textarea.fill("Следующий черновик");
          assert.equal(await send.isEnabled(), true);
          releaseUpload();
          await page.getByRole("button", { name: "Предпросмотр: first.txt", exact: true }).waitFor();
          assert.equal(await pendingClock.count(), 1);
          assert.ok(await pendingClock.evaluate(async el => {
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const a = el.getBoundingClientRect(), b = el.closest(".chat-attachment-group").getBoundingClientRect();
            const offset = [a.x - b.x, a.y - b.y, a.width, a.height, b.width, b.height];
            return el === window.batchClock &&
              el.querySelector("circle").getAnimations().length === 0 &&
              offset.every((value, i) => Math.abs(value - window.batchClockOffset[i]) < 1);
          }), "one clock keeps its batch geometry across individual confirmations");
          await assertClockPhase(pendingClock);
        } finally { releaseUpload(); releaseSecondUpload(); }
        await page.getByText(/Не удалось отправить «drop-a.txt»/).waitFor();
        assert.equal(await page.locator(".message-read-status .lucide-clock-3").count(), 0, "failed send stops the pending clock");
        assert.equal(await page.locator(".chat-pending-attachment progress").count(), 0);
        assert.equal(await page.locator(".chat-upload-heading").filter({ hasText: "Отправка не завершена" }).count(), 2);
        await page.getByRole("button", { name: "Закрыть уведомление об ошибке" }).click();
        assert.deepEqual(await page.locator(".chat-pending-attachment > span").allTextContents(), ["drop-a.txt", "drop-b.txt"]);
        assert.equal(await page.locator(".messages > .message").count(), 1, "partial server confirmation never splits the batch");
        assert.equal(await page.locator(".chat-attachment-group .chat-attachment-item").count(), 3);
        assert.equal(await page.locator(".chat-attachment-group").evaluate(el => el === window.outgoingBatch), true);
        assert.equal(await textarea.inputValue(), "Следующий черновик");
        await page.getByRole("button", { name: "Повторить", exact: true }).click();
        await page.locator(".chat-pending-attachment").first().waitFor({ state: "detached" });
        assert.equal(await page.locator(".message-read-status .lucide-clock-3").count(), 0, "confirmed send stops the pending clock");
        assert.equal(await page.locator(".chat-upload-progress").count(), 0);
        assert.equal(await textarea.inputValue(), "Следующий черновик", "retry does not overwrite the next draft");
        await textarea.fill("");
        assert.deepEqual(attempts.map(item => item.name), ["first.txt", "drop-a.txt", "drop-a.txt", "drop-b.txt"]);
        assert.deepEqual(attempts.map(item => item.caption), ["Общая подпись", "", "", ""]);
        assert.ok(attempts.every(item => item.id));
        assert.equal(attempts[1].id, attempts[2].id);
        assert.equal(new Set(attempts.map(item => item.id)).size, 3);
        assert.equal(peak, 1);
        assert.equal(messages.length, 3);
        await page.locator(".chat-attachment-group").waitFor();
        assert.equal(await page.locator(".chat-attachment-group").count(), 1);
        assert.equal(await page.locator(".chat-attachment-group .chat-attachment-item").count(), 3);
        assert.equal(await page.locator(".chat-attachment-group").evaluate(el => el === window.outgoingBatch), true,
          "final confirmation keeps the same message bubble");
        assert.equal(await page.locator(".chat-attachment-caption").innerText(), "Общая подпись");
        assert.match(await page.getByRole("link", { name: "Скачать все" }).getAttribute("href"), /group=true/);
        const archiveLink = page.getByRole("link", { name: "Скачать все" });
        const expectedArchive = await page.evaluate(value => {
          const date = new Date(value);
          return { name: "Attachments (" + date.toLocaleString("ru-RU", {
            day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
          }) + ").zip", offset: String(-date.getTimezoneOffset()) };
        }, messages[0].created_at);
        assert.equal(await archiveLink.getAttribute("download"), expectedArchive.name);
        assert.equal(new URL(await archiveLink.getAttribute("href"), HOST).searchParams.get("tz_offset"), expectedArchive.offset);
        assert.equal((await page.getByRole("link", { name: "Скачать все" }).textContent()).trim(), "");
        assert.equal(await page.getByRole("link", { name: "Скачать все" }).getAttribute("title"), "Скачать все");
        const gallery = page.locator(".chat-attachment-grid");
        assert.equal(await gallery.evaluate(el => getComputedStyle(el).display), "flex");
        assert.equal(await page.locator(".chat-attachment-group-heading b").getAttribute("data-chat-name-role"), "admin");
        assert.equal(await page.locator(".chat-attachment-item .message-topline b[data-chat-name-role]").count(), 0);
        assert.equal(await gallery.locator(".message-read-status").count(), 0);
        assert.equal(await page.locator(".chat-attachment-group-heading .message-read-status").count(), chat.type === "personal" ? 1 : 0);
        assert.equal(await gallery.locator(".message-delete-btn").count(), 3);
        assert.ok(await gallery.locator(".message-delete-btn").evaluateAll(buttons => buttons.every(button => {
          const style = getComputedStyle(button);
          return style.backgroundColor === "rgba(0, 0, 0, 0)" && style.borderTopWidth === "0px" &&
            getComputedStyle(button.closest(".message-topline")).backgroundColor === "rgba(0, 0, 0, 0)";
        })), "delete buttons have the standard transparent surface without a header pill");
        await page.getByText("Lesson excerpt", { exact: false }).first().waitFor();
        await page.getByRole("button", { name: "Предпросмотр: first.txt", exact: true }).click();
        const documentDialog = page.getByRole("dialog", { name: "first.txt" });
        await documentDialog.locator(".chat-document-full-text").waitFor();
        assert.match(await documentDialog.locator(".chat-document-full-text").textContent(), /Second paragraph/);
        const textBody = documentDialog.locator(".chat-document-full-text");
        assert.deepEqual(await textBody.evaluate(el => ({
          selectable: getComputedStyle(el).userSelect,
          insideLink: Boolean(el.closest("a")),
          contextMenu: el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))
        })), { selectable: "text", insideLink: false, contextMenu: true });
        await textBody.dblclick({ position: { x: 16, y: 12 } });
        assert.ok(await page.evaluate(() => window.getSelection().toString().length > 0),
          "desktop mouse can select preview text");
        await page.evaluate(() => window.getSelection().removeAllRanges());
        const downloadLink = documentDialog.getByRole("link", { name: "Скачать файл: first.txt", exact: true });
        assert.match(await downloadLink.getAttribute("href"), /download=true/);
        assert.equal(await downloadLink.getAttribute("download"), "first.txt");
        assert.equal(await documentDialog.locator(".chat-attachment-actions > *").count(), 1);
        assert.equal(await documentDialog.getByRole("button", { name: /^Поделиться/ }).count(), 0);
        const downloaded = page.waitForEvent("download");
        await downloadLink.click();
        const original = await downloaded;
        assert.equal(original.suggestedFilename(), "first.txt");
        assert.equal(await original.failure(), null);
        assert.equal(await readFile(await original.path(), "utf8"), "original bytes");
        await documentDialog.getByRole("button", { name: "Закрыть документ" }).click();
        assert.equal(await gallery.locator(".message-topline .chat-media-download").count(), 0);
        assert.equal(await gallery.getByRole("button", { name: "Предпросмотр: first.txt", exact: true }).getAttribute("download"), "first.txt");
        assert.equal(await textarea.inputValue(), "");
        await input.setInputFiles([file("oversize.txt", 1025), file("empty.txt", 0), file("valid.txt")]);
        await page.getByText("valid.txt", { exact: true }).waitFor();
        await page.getByText(/Слишком большие файлы: oversize.txt/).waitFor();
        assert.match(await page.locator(".native-feedback-error .toast-message").innerText(), /Пустые файлы: empty.txt/);
        await page.getByRole("button", { name: "Закрыть уведомление об ошибке" }).click();
        assert.deepEqual(await page.locator(".selected-file-name").allTextContents(), ["valid.txt"]);
        await textarea.fill("a".repeat(3901));
        await send.click();
        await page.getByText(/Текст к вложению слишком длинный/).waitFor();
        await page.getByRole("button", { name: "Закрыть уведомление об ошибке" }).click();
        assert.equal(attempts.length, 4, "invalid caption must not start any upload");
        assert.deepEqual(await page.locator(".selected-file-name").allTextContents(), ["valid.txt"]);
        await textarea.fill("");
        await page.getByRole("button", { name: "Убрать файл valid.txt" }).click();
        assert.equal(await send.isDisabled(), true);
        // Reproduce the reported sequence on both personal and participant APIs:
        // a separate file, then a group whose wall-clock timestamps sort earlier.
        await input.setInputFiles([file("standalone-order.txt")]);
        await send.click();
        await page.locator(".composer-attachments").waitFor({ state: "detached" });
        await page.getByRole("button", { name: "Предпросмотр: standalone-order.txt", exact: true }).waitFor();
        await input.setInputFiles([file("batch-order-2.txt"), file("batch-order-1.txt")]);
        await send.click();
        await page.locator(".composer-attachments").waitFor({ state: "detached" });
        await page.getByRole("button", { name: "Предпросмотр: batch-order-2.txt", exact: true }).waitFor();
        await page.locator(".chat-pending-attachment").first().waitFor({ state: "detached" });
        const order = async browserPage => browserPage.locator(".messages > .message").evaluateAll(rows =>
          rows.map(row => row.getAttribute("data-view-anchor")));
        assert.deepEqual((await order(page)).slice(-2), ["message:103", "message:104"]);
        assert.deepEqual(await page.locator(".chat-attachment-group").last().locator(".chat-attachment-item .chat-document-preview").evaluateAll(links => links.map(link => link.getAttribute("download"))),
          ["batch-order-1.txt", "batch-order-2.txt"]);
        assert.equal(await page.locator(".chat-attachment-filename").count(), 0);
        // Independent recipient session receives the same messages in reverse
        // arrival order, then reads the canonical server history on reload.
        const recipient = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        try {
          await recipient.addInitScript(() => {
            localStorage.setItem("uknowapp-auth", "1");
            window.EventSource = class extends EventTarget {
              constructor() { super(); window.orderStream = this; }
              close() {}
            };
          });
          const receiver = await recipient.newPage();
          let snapshot = messages.slice(0, 3);
          await receiver.route("**/api/**", async route => {
            const url = new URL(route.request().url()), path = url.pathname;
            let json = [];
            if (path === "/api/panel/me") json = { ...teacher, permissions: ["dialogs.own"] };
            else if (path === "/api/panel/personal-conversations") json = chat.type === "personal" ? [{ ...personal, title: "Администратор" }] : [];
            else if (path === "/api/panel/conversations") json = chat.type === "personal" ? [] : [participant];
            else if (path === base + "/messages") json = url.searchParams.has("around_id") || url.searchParams.has("first_unread")
              ? { messages: snapshot, has_older: false, has_newer: false, anchor_id: Number(url.searchParams.get("around_id")) || snapshot[0]?.id }
              : snapshot;
            else if (path === base + "/sync") json = { messages: [], updated_messages: [], deleted_message_ids: [], has_more: false, summary: chat };
            else if (/\/media$/.test(path) && url.searchParams.has("document_preview")) json = { lines: ["Preview"] };
            await route.fulfill({ json });
          });
          await receiver.goto(HOST + "/dialogs");
          await receiver.locator(".chat-item").first().click();
          await receiver.getByRole("button", { name: "Предпросмотр: first.txt", exact: true }).waitFor();
          await receiver.waitForFunction(() => window.orderStream);
          let eventId = 900;
          for (const message of messages.slice(3).reverse()) {
            await receiver.evaluate(({ message, chat, eventId }) => window.orderStream.dispatchEvent(new MessageEvent("update", {
              data: JSON.stringify({ event_id: eventId, action: "upsert", conversation_id: chat.id,
                conversation_type: chat.type, message_id: message.id, message, summary: chat }),
            })), { message, chat, eventId: ++eventId });
            await receiver.getByRole("button", { name: "Предпросмотр: " + message.metadata.media.file_name, exact: true }).waitFor();
          }
          assert.deepEqual(await order(receiver), await order(page), "sender and recipient converge after out-of-order SSE");
          snapshot = messages.slice();
          await receiver.reload();
          await receiver.locator(".chat-item").first().waitFor();
          await receiver.getByRole("button", { name: "Предпросмотр: batch-order-2.txt", exact: true }).waitFor();
          assert.deepEqual(await order(receiver), await order(page), "reloading preserves the same order");
        } finally { await recipient.close(); }
        // Both personal and participant text sends appear while the first
        // response is deliberately blocked, without changing client IDs.
        await textarea.fill("Мгновенное сообщение 1");
        await send.click();
        try {
          await page.getByText("Мгновенное сообщение 1", { exact: true }).waitFor();
          assert.equal(await textarea.inputValue(), "");
          await textarea.fill("Мгновенное сообщение 2");
          await send.click();
          await page.getByText("Мгновенное сообщение 2", { exact: true }).waitFor();
          assert.equal(await textarea.inputValue(), "");
          assert.equal(messages.some(row => row.text === "Мгновенное сообщение 1"), false);
        } finally { releaseText(); }
        await page.waitForFunction(() => [...document.querySelectorAll(".messages [data-view-anchor]")].filter(el =>
          el.textContent.includes("Мгновенное сообщение")).every(el => /^message:\d+$/.test(el.dataset.viewAnchor)));
        assert.deepEqual(sentTexts.map(body => body.text), ["Мгновенное сообщение 1", "Мгновенное сообщение 2"]);
        assert.equal(new Set(sentTexts.map(body => body.client_message_id)).size, 2);
        // A maximum-size album must retain the same animated receipt through
        // all twelve partial confirmations, even when actual dimensions arrive.
        const names = Array.from({ length: 13 }, (_, index) => "clock-batch-" + String(index).padStart(2, "0") + ".txt");
        await input.setInputFiles(names.map(name => file(name)));
        await send.click();
        try {
          const clock = page.locator('.chat-attachment-group-heading .message-read-status[aria-label="Отправляется"] .lucide-clock-3');
          await clock.waitFor();
          await assertClockPhase(clock);
          await clock.evaluate(async el => {
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const group = el.closest(".chat-attachment-group");
            const a = el.getBoundingClientRect(), b = group.getBoundingClientRect();
            window.largeBatchClock = { el, group,
              offset: [a.x - b.x, a.y - b.y, a.width, a.height, b.width, b.height] };
          });
          assert.equal(await clock.count(), 1);
          // Hide the batch and remount it while the network is still blocked.
          // Its visible phase must not reset to a new component-local zero.
          const filter = page.getByLabel("Фильтр сообщений");
          await filter.selectOption("audio");
          await clock.waitFor({ state: "detached" });
          await filter.selectOption("all");
          await clock.waitFor();
          await assertClockPhase(clock);
          await clock.evaluate(async el => {
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const group = el.closest(".chat-attachment-group");
            const a = el.getBoundingClientRect(), b = group.getBoundingClientRect();
            window.largeBatchClock = { el, group,
              offset: [a.x - b.x, a.y - b.y, a.width, a.height, b.width, b.height] };
          });
          for (let index = 0; index < names.length - 1; index++) {
            batchReleases[index]();
            await page.getByRole("button", { name: "Предпросмотр: " + names[index], exact: true }).waitFor();
            assert.equal(await clock.count(), 1);
            assert.ok(await clock.evaluate(async el => {
              await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
              const saved = window.largeBatchClock, group = el.closest(".chat-attachment-group");
              const a = el.getBoundingClientRect(), b = group.getBoundingClientRect();
              return el === saved.el && group === saved.group &&
                [a.x - b.x, a.y - b.y, a.width, a.height, b.width, b.height].every((value, i) => Math.abs(value - saved.offset[i]) < 1);
            }), "batch clock stays stable after file " + (index + 1));
            await assertClockPhase(clock);
          }
        } finally { batchReleases.forEach(release => release()); }
        await page.locator(".message-read-status .lucide-clock-3").waitFor({ state: "detached" });
        await page.getByRole("button", { name: "Предпросмотр: " + names.at(-1), exact: true }).waitFor();
        assert.equal(await page.locator(".chat-attachment-group").last().locator(".chat-attachment-item").count(), 13);
        // Deterministic capture simulation without a physical microphone.
        await page.evaluate(() => {
          window.recordingTracksStopped = 0;
          window.denyMicrophone = false;
          Object.defineProperty(navigator.mediaDevices, "getUserMedia", { configurable: true, value: async constraints => {
            if (!constraints.audio || constraints.video) throw new Error("unexpected capture constraints");
            if (window.denyMicrophone) throw new DOMException("Denied", "NotAllowedError");
            return { getTracks: () => [{ stop: () => window.recordingTracksStopped++ }] };
          }});
          window.MediaRecorder = class {
            static isTypeSupported(type) { return type === "audio/mp4"; }
            constructor(stream, options) { this.mimeType = options.mimeType; this.state = "inactive"; }
            start() { this.state = "recording"; }
            stop() {
              this.state = "inactive";
              queueMicrotask(() => {
                this.ondataavailable?.({ data: new Blob(["fake audio bytes"], { type: this.mimeType }) });
                this.onstop?.();
              });
            }
          };
        });
        const microphone = page.getByRole("button", { name: "Записать аудио", exact: true });
        const stopRecording = page.getByRole("button", { name: "Остановить запись аудио", exact: true });
        const attemptCount = attempts.length;
        await microphone.click();
        await stopRecording.waitFor();
        assert.equal(await send.isEnabled(), false);
        await page.getByRole("button", { name: "Отменить запись", exact: true }).click();
        await microphone.waitFor();
        assert.equal(await page.locator(".composer-attachments").count(), 0);
        assert.equal(await page.evaluate(() => window.recordingTracksStopped), 1);
        await microphone.click();
        await stopRecording.click();
        await page.locator(".selected-file-name").waitFor();
        assert.match(await page.locator(".selected-file-name").innerText(), /^Аудиозапись-.*\.m4a$/);
        assert.equal(await page.evaluate(() => window.recordingTracksStopped), 2);
        assert.equal(attempts.length, attemptCount, "recording does not upload before Send");
        await send.click();
        await page.getByRole("button", { name: /Воспроизвести аудио: Аудиозапись-/ }).waitFor();
        assert.equal(attempts.length, attemptCount + 1);
        await page.evaluate(() => { window.denyMicrophone = true; });
        await microphone.click();
        await page.getByText("Разрешите доступ к микрофону в настройках браузера", { exact: true }).waitFor();
        assert.equal(await page.locator(".composer-attachments").count(), 0);
        assert.deepEqual(pageErrors, [], "opening a dialog and editing attachments must not throw");
      } finally { await context.close(); }
    }
  } finally {
    await browser?.close();
    await new Promise((resolve, reject) => server.httpServer.close(error => error ? reject(error) : resolve()));
  }
});


test("responsive attachment gallery keeps previews, role color and original actions", { timeout: 60000 }, async () => {
  const server = await preview({ plugins: [nativeDownloadFixture()], preview: { host: "127.0.0.1", port: PORT, strictPort: true }, logLevel: "error" });
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, hasTouch: true });
    const page = await context.newPage();
    await context.addInitScript(() => {
      localStorage.setItem("uknowapp-auth", "1");
      window.EventSource = class extends EventTarget { close() {} };
    });
    const messages = [
      ["worksheet.pdf", "application/pdf"], ["lesson.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
      ["example.py", "application/octet-stream"], ["notes.txt", "text/plain"], ["archive.zip", "application/zip"],
      ["picture.png", "image/png"], ["audio.mp3", "audio/mpeg"], ["clip.mp4", "video/mp4"],
    ].map(([file_name, mime_type], index) => ({
      id: 501 + index, sender: student.full_name, sender_role: "student", content_type: "document",
      text: "", created_at: personal.created_at, metadata: { attachment_group: { id: "gallery", index },
        media: { kind: "document", file_name, mime_type, archive_status: "stored", file_size: 100 } },
    }));
    // A single delivered file must not mark the entire group delivered.
    messages[0].metadata.messenger_deliveries = { telegram: { delivered: [{ user_id: teacher.id }] } };
    let includeLaterHistory = false;
    const historyMessages = [...messages, ...Array.from({ length: 12 }, (_, index) => ({
      id: 600 + index, sender: student.full_name, sender_role: "student", content_type: "text",
      text: "Later message " + index, created_at: new Date(Date.parse(personal.created_at) + (index + 1) * 60000).toISOString(),
    }))];
    // Different portrait and landscape proportions expose fixed-box letterboxing.
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAADAAAAAbCAIAAAC1C5slAAAAPElEQVR4nO3OIQHAIAAAQUYYUk2tf4h5zEkQfwnuWd87bjJPB3aFpJAUkkJSSApJISkkhaSQFJJCcl3oB0njARpNQAe3AAAAAElFTkSuQmCC", "base64");
    const pdfPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABgAAAAiCAIAAADK9I5kAAAAKElEQVR4nGNUS4phoAZgooopowaNGjRq0KhBowaNGjRq0KhBowZhAAD0ZwEorSlNJwAAAABJRU5ErkJggg==", "base64");
    const videoPoster = portraitPoster();
    const pdfRequests = [], posterRequests = [], videoRequests = [];
    let releasePoster;
    const delayedPoster = new Promise(resolve => { releasePoster = resolve; });
    await page.route("**/api/**", async route => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      let json = [];
      if (path === "/api/panel/me") json = { role: "admin", full_name: "Администратор",
        permissions: ["dialogs.observe", "dialogs.own", "structure.view", "users.manage"] };
      else if (path === "/api/panel/conversations") json = [participant];
      else if (path === "/api/panel/conversations/7/messages") {
        // Restoring a saved scroll anchor uses the window response, not the
        // ordinary message array. Mirror the actual API contract.
        json = url.searchParams.has("around_id") || url.searchParams.has("first_unread")
          ? { messages: includeLaterHistory ? historyMessages : messages, has_older: false, has_newer: false, anchor_id: Number(url.searchParams.get("around_id")) || messages[0].id }
          : includeLaterHistory ? historyMessages : messages;
      }
      else if (path === "/api/panel/conversations/7/sync") json = { messages: [], updated_messages: [],
        deleted_message_ids: [], has_more: false, summary: participant };
      else if (path === "/api/admin/overview") json = { teachers: [] };
      else if (url.searchParams.has("document_preview")) {
        if (path.endsWith("/501/media")) {
          pdfRequests.push(Number(url.searchParams.get("page")));
          return route.fulfill({ contentType: "image/png", headers: { "X-Preview-Pages": "2" }, body: pdfPng });
        }
        json = { lines: ["Actual excerpt", "Read the original file", ...Array.from({ length: 60 }, (_, i) => "Line " + i)] };
      }
      if (/\/media$/.test(path) && url.searchParams.has("download")) return route.continue();
      if (path.endsWith("/508/media") && url.searchParams.has("preview")) {
        posterRequests.push(path);
        await delayedPoster;
        return route.fulfill({ contentType: "image/jpeg", body: videoPoster });
      }
      if (path.endsWith("/508/media")) {
        videoRequests.push(route.request().headers()["range"] || "full");
        return route.fulfill({ contentType: "video/webm", body: inlineTestVideo() });
      }
      if (path.endsWith("/507/media")) {
        // Three seconds of valid PCM WAV, not an empty audio element.
        const samples = 24000;
        const wav = Buffer.alloc(44 + samples * 2);
        wav.write("RIFF", 0); wav.writeUInt32LE(wav.length - 8, 4);
        wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16);
        wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
        wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
        wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
        wav.write("data", 36); wav.writeUInt32LE(samples * 2, 40);
        // Real tone in the first two seconds, then silence, to verify the
        // analyser is driven by actual audio rather than playback state.
        for (let i=0;i<16000;i++) wav.writeInt16LE(Math.round(10000*Math.sin(i*2*Math.PI*440/8000)),44+i*2);
        return fulfillSeekableMedia(route, wav, "audio/wav");
      }
      if (path.endsWith("/506/media")) return route.fulfill({ contentType: "image/png", body: png });
      await route.fulfill({ json });
    });
    await page.goto(HOST + "/dialogs");
    await page.locator(".chat-item").first().click();
    const gallery = page.locator(".chat-attachment-grid");
    await gallery.waitFor();
    assert.equal(await gallery.evaluate(el => getComputedStyle(el).display), "flex");
    assert.ok(await gallery.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    const sender = page.locator(".chat-attachment-group-heading b");
    const groupHeader = page.locator(".chat-attachment-group-heading");
    const groupDelivery = groupHeader.getByRole("button", { name: "Подробности внешней доставки" });
    const checkGroupDelivery = async () => {
      assert.equal(await groupDelivery.count(), 1);
      assert.equal(await gallery.locator(".message-detail-btn, .message-delivery-popover").count(), 0);
      assert.equal(await groupDelivery.getAttribute("data-delivery-complete"), null);
      assert.ok(await groupHeader.evaluate(el => {
        const info = getComputedStyle(el.querySelector(".message-detail-btn"));
        const download = getComputedStyle(el.querySelector(".chat-media-download"));
        return info.color === download.color && info.opacity === download.opacity;
      }), "partially delivered group uses the same neutral icon style as download");
      await groupDelivery.click();
      const popup = page.getByRole("dialog", { name: "Подробности внешней доставки" });
      await popup.waitFor({ state: "visible" });
      assert.deepEqual(await popup.locator(".delivery-state").allTextContents(),
        ["Отправитель", "Получатель", "Отправлено частично", "Не отправлено"]);
      await popup.getByRole("button", { name: "Закрыть подробности доставки" }).click();
    };
    await checkGroupDelivery();
    assert.equal(await gallery.locator(".chat-attachment-filename").count(), 0);
    assert.equal(await gallery.locator(".message-topline .chat-media-download").count(), 0);
    assert.equal(await gallery.locator(".chat-attachment-item > .message-content > .message-topline").count(), 0,
      "received attachment cards have no empty header row");
    assert.ok(await groupHeader.locator(".chat-media-download").evaluate(el => {
      const style = getComputedStyle(el);
      return style.backgroundColor === "rgba(0, 0, 0, 0)" && style.borderTopWidth === "0px" &&
        el.textContent.trim() === "" && Math.abs(el.clientWidth - el.clientHeight) < 1;
    }), "download all shares the quiet message-action style");
    const groupMetadataAligned = () => groupHeader.evaluate(el => {
      const time = el.querySelector("time.message-time");
      const name = el.querySelector("b");
      if (!time || !time.textContent.trim() || !name) return false;
      const header = el.getBoundingClientRect();
      const timestamp = time.getBoundingClientRect();
      const author = name.getBoundingClientRect();
      const info = el.querySelector(".message-detail-btn").getBoundingClientRect();
      const download = el.querySelector(".chat-media-download").getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(time);
      const text = range.getBoundingClientRect();
      const a = el.querySelector(".message-detail-btn > svg").getBoundingClientRect();
      const b = el.querySelector(".chat-media-download > svg").getBoundingClientRect();
      const centerY = rect => (rect.top + rect.bottom) / 2;
      return Math.abs(a.left - text.right - (b.left - a.right)) < 2 &&
        Math.abs(centerY(a) - centerY(b)) < 1 &&
        Math.abs(centerY(a) - centerY(text)) < 2 &&
        Math.abs(timestamp.height - info.height) < 1 &&
        Math.abs(download.right - header.right + parseFloat(getComputedStyle(el).paddingRight)) < 2 &&
        timestamp.right <= info.left + 1 && info.right <= download.left + 1 &&
        Math.abs(info.width - download.width) < 1 && Math.abs(info.height - download.height) < 1 &&
        timestamp.left >= author.right - 2 &&
        Math.abs((timestamp.top + timestamp.bottom) / 2 - (author.top + author.bottom) / 2) < 2 &&
        !/вложений/.test(el.textContent);
    });
    assert.ok(await groupMetadataAligned(), "group time is right-aligned without an attachment count");
    assert.equal(await gallery.locator(".chat-attachment-size").count(), 0);
    assert.equal(await sender.getAttribute("data-chat-name-role"), "student");
    assert.equal(await sender.evaluate(el => {
      const sample = document.createElement("span");
      sample.style.color = "var(--role-student)";
      el.appendChild(sample);
      const matches = getComputedStyle(el).color === getComputedStyle(sample).color;
      sample.remove();
      return matches;
    }), true);
    await page.getByRole("button", { name: "Предпросмотр: worksheet.pdf", exact: true }).scrollIntoViewIfNeeded();
    await page.getByAltText("Первая страница: worksheet.pdf").waitFor();
    await page.locator('.chat-file-cover[data-file-type="py"] svg').waitFor();
    await page.getByRole("button", { name: "Предпросмотр: lesson.docx", exact: true }).scrollIntoViewIfNeeded();
    await page.getByText("Actual excerpt", { exact: false }).first().waitFor();
    const codeTile = gallery.locator(".chat-attachment-item").filter({ has: page.locator('.chat-attachment-visual [download="example.py"]') });
    // Scroll and resolve this specific preview, not a different document's
    // excerpt. Lazy loading may replace the clicked child while the browser
    // is dispatching the mouse gesture.
    const codePreview = codeTile.locator(".chat-document-preview");
    await codePreview.scrollIntoViewIfNeeded();
    await codePreview.locator(".chat-document-lines").waitFor();
    const nativeFileLink = async (surface, filename) => {
      await surface.scrollIntoViewIfNeeded();
      const result = await surface.evaluate(el => ({
        tag: el.tagName, href: el.getAttribute("href"), download: el.getAttribute("download"),
        contextAllowed: el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })),
      }));
      assert.equal(result.tag, "A");
      assert.match(result.href, /[?&]download=true/);
      assert.doesNotMatch(result.href, /blob:|document_preview|preview=true/);
      assert.equal(result.download, filename);
      assert.equal(result.contextAllowed, true, "browser owns the context menu");
      assert.equal(await page.locator(".chat-file-menu").count(), 0);
    };
    await nativeFileLink(codePreview, "example.py");
    await nativeFileLink(gallery.locator(".chat-attachment-item").filter({ has: page.locator('.chat-attachment-visual [download="worksheet.pdf"]') }).locator(".chat-document-preview"), "worksheet.pdf");
    await nativeFileLink(gallery.locator(".chat-attachment-item").filter({ has: page.locator('.chat-attachment-visual [download="lesson.docx"]') }).locator(".chat-document-preview"), "lesson.docx");
    const viewerErrors = [];
    const captureViewerError = error => viewerErrors.push(error.message);
    page.on("pageerror", captureViewerError);
    await page.getByRole("button", { name: "Предпросмотр: worksheet.pdf" }).click();
    const dialog = page.getByRole("dialog", { name: "worksheet.pdf" });
    try {
      await dialog.getByAltText("Страница 1", { exact: true }).waitFor({ timeout: 5000 });
    } catch (error) {
      throw new Error("Opening PDF viewer failed: " + (viewerErrors.join("; ") || error.message), { cause: error });
    }
    assert.deepEqual(viewerErrors, [], "opening PDF viewer must not throw");
    page.off("pageerror", captureViewerError);
    assert.equal(await dialog.locator(".chat-viewer-arrow, .chat-viewer-pagination").count(), 0);
    const pageSelector = dialog.getByRole("combobox", { name: "Страница PDF" });
    assert.equal(await pageSelector.count(), 1);
    assert.deepEqual(await pageSelector.locator("option").evaluateAll(options => options.map(option => option.value)), ["1", "2"]);
    assert.equal(await pageSelector.inputValue(), "1");
    const strip = page.locator(".chat-viewer-file-strip");
    assert.equal(await strip.locator("button").count(), 8);
    assert.deepEqual(await strip.locator("button").evaluateAll(buttons => buttons.map(button => button.title)),
      ["worksheet.pdf", "lesson.docx", "example.py", "notes.txt", "archive.zip", "picture.png", "audio.mp3", "clip.mp4"]);
    assert.equal(videoRequests.length, 0, "history and document preview do not preload video originals");
    await strip.getByRole("button", { name: "Перейти к вложению: clip.mp4", exact: true }).click();
    await page.getByRole("dialog", { name: "clip.mp4" }).locator("video").waitFor();
    assert.match(await page.getByRole("dialog", { name: "clip.mp4" }).locator("video").getAttribute("poster"), /\\?preview=true$/);
    assert.equal(await strip.locator('[aria-current="true"]').getAttribute("title"), "clip.mp4");
    await strip.getByRole("button", { name: "Перейти к вложению: worksheet.pdf", exact: true }).click();
    await dialog.getByAltText("Страница 1", { exact: true }).waitFor();
    await dialog.getByRole("combobox", { name: "Страница PDF" }).selectOption("2");
    await dialog.getByAltText("Страница 2", { exact: true }).waitFor();
    assert.equal(await dialog.getByRole("combobox", { name: "Страница PDF" }).inputValue(), "2");
    assert.ok(pdfRequests.includes(2));
    const pageTwoRequests = pdfRequests.filter(value => value === 2).length;
    // The page-count receipt must not restart loading the same page.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(pdfRequests.filter(value => value === 2).length, pageTwoRequests);
    assert.equal(await dialog.getByAltText("Страница 2", { exact: true }).count(), 1);
    assert.equal(pdfRequests.filter(value => value === 1).length, 1, "thumbnail and reopened viewer share the first page");
    await dialog.locator(".chat-viewer-stage").press("ArrowRight");
    const nextDocument = page.getByRole("dialog", { name: "lesson.docx" });
    await nextDocument.getByRole("heading", { name: "lesson.docx" }).waitFor();
    assert.equal(await nextDocument.locator(".chat-viewer-arrow, .chat-viewer-pagination").count(), 0);
    await nextDocument.locator(".chat-viewer-stage").press("ArrowLeft");
    await dialog.getByAltText("Страница 2", { exact: true }).waitFor();
    assert.equal(await dialog.getByRole("combobox", { name: "Страница PDF" }).inputValue(), "2");
    assert.match(await dialog.getByRole("link", { name: "Скачать файл: worksheet.pdf", exact: true }).getAttribute("href"), /download=true/);
    await dialog.getByRole("button", { name: "Закрыть документ" }).click();
    const aligned = () => gallery.locator(".chat-attachment-item").evaluateAll(tiles =>
      tiles.every(tile => {
        const card = tile.getBoundingClientRect();
        const row = tiles.filter(other => Math.abs(other.getBoundingClientRect().top - card.top) < 2);
        const visual = tile.querySelector(".chat-attachment-visual").getBoundingClientRect();
        const style = getComputedStyle(tile);
        const insetX = parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth);
        const insetY = parseFloat(style.paddingTop) + parseFloat(style.borderTopWidth);
        return row.every(other => Math.abs(other.getBoundingClientRect().height - card.height) < 2) &&
          Math.abs(visual.left - card.left - insetX) < 2 &&
          Math.abs(visual.top - card.top - insetY) < 2 &&
          Math.abs(visual.width - (card.width - 2 * insetX)) < 3 &&
          Math.abs(visual.height - (card.height - 2 * insetY)) < 3 &&
          !tile.querySelector(".message-topline .chat-media-download");
      }));
    const contours = () => gallery.locator(".chat-media-image, .chat-document-thumbnail").evaluateAll(images =>
      images.filter(img => img.naturalWidth > 0).every(img => {
        const rect = img.getBoundingClientRect();
        const frame = img.closest(".chat-attachment-visual").getBoundingClientRect();
        return getComputedStyle(img).objectFit === "contain" &&
          Math.abs(rect.width - frame.width) < 2 &&
          Math.abs(rect.height - frame.height) < 2 &&
          Math.abs((rect.left + rect.right) / 2 - (frame.left + frame.right) / 2) < 2 &&
          Math.abs((rect.top + rect.bottom) / 2 - (frame.top + frame.bottom) / 2) < 2 &&
          getComputedStyle(img.closest(".chat-attachment-visual")).backgroundColor === "rgba(0, 0, 0, 0)";
      }));
    assert.ok(await aligned(), "all cards align within their own row before previews load");
    await gallery.locator(".chat-attachment-item").filter({ has: page.locator(".chat-attachment-visual .chat-media-frame") }).locator(".chat-media-frame").scrollIntoViewIfNeeded();
    await page.waitForFunction(() => [...document.querySelectorAll(".chat-attachment-item .chat-media-image, .chat-attachment-item .chat-document-thumbnail")].filter(img => img.naturalWidth > 0).length === 2);
    assert.ok(await contours(), "loaded previews maximize the slot without distorting or painting a matte");
    assert.ok(await gallery.evaluate(el=>{
      const frames=[...el.querySelectorAll(".chat-attachment-visual")];
      const reference=frames.find(frame=>frame.querySelector(".chat-media-image"));
      if (!reference || frames.length<8) return false;
      const png=getComputedStyle(reference,"::after");
      const outer=getComputedStyle(el.closest(".chat-attachment-group"));
      const inset=parseFloat(outer.paddingBottom)+parseFloat(outer.borderBottomWidth);
      return png.borderTopWidth==="1px" && png.borderRadius==="7px" &&
        outer.borderBottomLeftRadius==="12px" &&
        parseFloat(outer.borderBottomLeftRadius)-parseFloat(png.borderRadius)===inset &&
        outer.borderBottomRightRadius===outer.borderBottomLeftRadius &&
        frames.every(frame=>{
          const rim=getComputedStyle(frame,"::after");
          return rim.borderTopWidth===png.borderTopWidth && rim.borderColor===png.borderColor &&
            rim.borderRadius===png.borderRadius && rim.pointerEvents==="none" &&
            getComputedStyle(frame).backgroundColor==="rgba(0, 0, 0, 0)";
        }) && getComputedStyle(el.querySelector(".chat-audio-player")).backgroundColor==="rgba(0, 0, 0, 0)";
    }),"all attachment previews share the PNG contour and transparent role background");
    assert.ok(await aligned(), "decoded previews preserve row alignment");
    // A deliberately late poster has a different ratio from its reserved
    // slot. The group and every card must stay pixel-stable on decode.
    await page.waitForFunction(() => {
      const el = document.querySelector(".chat-attachment-grid");
      return el && [...el.children].every(card => card.style.getPropertyValue("--attachment-tile-width"));
    });
    const geometry = () => gallery.evaluate(el => {
      const origin = el.getBoundingClientRect();
      const group = el.closest(".chat-attachment-group").getBoundingClientRect();
      return { width: group.width, height: group.height, tiles: [...el.children].map(card => {
        const r = card.getBoundingClientRect();
        return [r.left - origin.left, r.top - origin.top, r.width, r.height];
      }) };
    });
    await gallery.getByRole("button", { name: "Воспроизвести видео: clip.mp4", exact: true }).scrollIntoViewIfNeeded();
    const beforePoster = await geometry();
    assert.equal(await gallery.locator(".chat-video-poster img").count(), 0);
    releasePoster();
    await gallery.locator(".chat-video-poster img").waitFor();
    await page.waitForFunction(() => document.querySelector(".chat-video-poster img")?.naturalWidth > 0);
    assert.deepEqual(await geometry(), beforePoster, "late decoding must not resize or repack any message tile");
    // Hover at the center and at the edge, where moving or resizing a
    // control can cause an endless enter/leave loop. Use actual mouse input.
    const playButton = gallery.getByRole("button", { name: "Воспроизвести видео: clip.mp4", exact: true });
    await playButton.scrollIntoViewIfNeeded();
    const stableHover = async (control, instant = false) => {
      await control.scrollIntoViewIfNeeded();
      await page.mouse.move(1, 1);
      const original = await control.boundingBox();
      assert.ok(original);
      for (const fraction of [.5, .15, .85]) {
        await page.mouse.move(original.x + original.width * fraction, original.y + original.height * .5);
        const samples = await control.evaluate(async el => {
          const values = [];
          for (let frame = 0; frame < 5; frame++) {
            await new Promise(resolve => requestAnimationFrame(resolve));
            const r = el.getBoundingClientRect(), s = getComputedStyle(el);
            values.push({ x: r.x, y: r.y, width: r.width, height: r.height,
              hovered: el.matches(":hover"), transform: s.transform, image: s.backgroundImage,
              color: s.backgroundColor, shadow: s.boxShadow, transition: s.transitionDuration });
          }
          return values;
        });
        for (const sample of samples) {
          assert.ok(sample.hovered, "hover must not lose its hit target");
          for (const key of ["x", "y", "width", "height"]) assert.ok(Math.abs(sample[key] - original[key]) < 1, "hover must not move or resize control");
        }
        if (instant) {
          assert.ok(samples.every(s => s.image === "none" && s.shadow === "none" && s.transition === "0s"));
          assert.ok(samples.every(s => s.color === samples[0].color), "audio hover paint stays stable");
        }
      }
      await page.mouse.move(1, 1);
    };
    await stableHover(playButton);
    await stableHover(groupHeader.locator(".chat-media-download"));
    assert.equal(await page.locator("dialog.chat-gallery-viewer[open]").count(), 0, "hover does not open playback");
    const videoTile = gallery.locator(".chat-attachment-item").filter({ has: page.locator('.chat-attachment-visual [download="clip.mp4"]') });
    await videoTile.scrollIntoViewIfNeeded();
    await videoTile.locator(".chat-video-poster img").waitFor({ timeout: 10000 });
    assert.equal(await gallery.locator("video, audio").count(), 0, "history contains previews, not hidden media players");
    assert.ok(posterRequests.length > 0, "visible video requested its poster");
    assert.equal(await videoTile.locator(".chat-video-poster img").evaluate(async image => {
      await image.decode();
      return image.naturalWidth / image.naturalHeight;
    }), 27 / 48, "poster has real portrait dimensions");
    assert.equal(await videoTile.locator(".chat-video-preview").evaluate(el =>
      Number(getComputedStyle(el).getPropertyValue("--preview-ratio"))), 27 / 48, "poster contour reaches preview");
    const nativeVideoFits = await videoTile.locator(".chat-video-poster img").evaluate(video => {
      const rect = video.getBoundingClientRect();
      const slot = video.closest(".chat-attachment-visual").getBoundingClientRect();
      return getComputedStyle(video).objectFit === "contain" &&
        Math.abs(rect.width - slot.width) < 2 && Math.abs(rect.height - slot.height) < 2;
    });
    assert.ok(nativeVideoFits, "portrait poster fills its reserved desktop slot without resizing it");
    const intrinsicWidths = () => gallery.evaluate(el => {
      const tiles = [...el.querySelectorAll(".chat-attachment-item")];
      return [tiles[0], tiles[5], tiles.at(-1)].every(tile => {
        const card = tile.getBoundingClientRect();
        const ratio = Number(tile.style.getPropertyValue("--card-layout-ratio"));
        const max = el.clientWidth;
        return ratio > 0 && Math.abs(card.width - Math.min(max, card.height * ratio)) < 3;
      });
    });
    assert.ok(await intrinsicWidths(), "desktop mosaic follows reserved media ratios");
    const filledRows = () => gallery.evaluate(el => {
      const bounds = el.getBoundingClientRect();
      const rows = new Map();
      for (const tile of el.children) {
        const rect = tile.getBoundingClientRect();
        const key = Math.round(rect.top);
        rows.set(key, Math.max(rows.get(key) || 0, rect.right));
      }
      return [...rows.values()].every(right => Math.abs(bounds.right - right) < 3);
    });
    await page.waitForFunction(() => {
      const el = document.querySelector(".chat-attachment-grid");
      return el && [...el.children].every(card => card.style.getPropertyValue("--attachment-tile-width"));
    });
    assert.ok(await filledRows(), "every desktop row fills the gallery, including the last row");
    await page.waitForFunction(() => {
      const gallery = document.querySelector(".chat-attachment-grid");
      const bounds = gallery.getBoundingClientRect();
      const group = gallery.closest(".chat-attachment-group");
      const right = Math.max(...[...gallery.children].map(card => card.getBoundingClientRect().right));
      const groupBounds = group.getBoundingClientRect();
      const inset = groupBounds.right - bounds.right;
      return Math.abs(bounds.right - right) < 3 && inset < 12;
    }, null, { timeout: 5000 });
    // The video was explicitly opened in the gallery earlier. Hover must
    // not start a fresh request after that player was released.
    const beforeHoverRequests = videoRequests.length;
    await playButton.hover();
    assert.equal(await gallery.locator("video, audio").count(), 0);
    assert.equal(videoRequests.length, beforeHoverRequests, "hover does not request the video again");
    await playButton.click();
    await page.waitForFunction(() => {
      const video = document.querySelector(".chat-inline-video");
      return video && video.currentTime > .1 && !video.paused && video.videoWidth > 0;
    });
    assert.equal(await page.locator("dialog.chat-gallery-viewer[open]").count(), 0);
    assert.ok(await gallery.locator(".chat-inline-video").evaluate(video => {
      const visual = video.closest(".chat-attachment-visual");
      const rect = video.getBoundingClientRect(), slot = visual.getBoundingClientRect();
      return video.controls && video.playsInline && !video.disablePictureInPicture &&
        !video.hasAttribute("disablepictureinpicture") &&
        Math.abs(rect.top - slot.top) < 2 && Math.abs(rect.bottom - slot.bottom) < 2 &&
        !visual.querySelector(".chat-inline-video-toolbar, .chat-inline-video-layer button") &&
        [...visual.querySelectorAll(".chat-media-open, .chat-media-open-play")].every(el => getComputedStyle(el).display === "none");
    }), "desktop playback has no app controls over native video");
    assert.ok(await gallery.locator(".chat-inline-video").evaluate(async video => {
      const frame = await new Promise(resolve => {
        if (typeof video.requestVideoFrameCallback !== "function") return resolve(null);
        const timer = setTimeout(() => resolve(null), 1500);
        video.requestVideoFrameCallback((_, metadata) => { clearTimeout(timer); resolve(metadata); });
      });
      return frame && frame.width > 0 && frame.height > 0;
    }), "inline native video presents a decoded frame");
    // Real playback retains its mounted native player and original source.
    const replayVideo = gallery.locator("video.chat-inline-video");
    await replayVideo.evaluate(el => { window.replayVideo = el; window.replaySource = el.getAttribute("src"); });
    await page.waitForFunction(() => window.replayVideo.ended);
    const beforeReplayRequests = videoRequests.length;
    await replayVideo.evaluate(el => el.play());
    await page.waitForFunction(() => !window.replayVideo.paused && window.replayVideo.currentTime > .1);
    assert.ok(await replayVideo.evaluate(el => el === window.replayVideo && el.getAttribute("src") === window.replaySource));
    assert.equal(videoRequests.length, beforeReplayRequests, "fully buffered fixture replays without another original request");
    await page.waitForFunction(() => window.replayVideo.ended);

    // Audio uses the exact same explicit gesture and single-player ownership.
    const audioPlay = gallery.getByRole("button", { name: "Воспроизвести аудио: audio.mp3", exact: true });
    const audioVisual = gallery.locator(".chat-attachment-visual").filter({ has: page.locator('a.chat-audio-play[download="audio.mp3"]') });
    await audioPlay.scrollIntoViewIfNeeded();
    const audioControlFits = () => audioVisual.evaluate(el => {
      const player = el.querySelector(".chat-audio-player");
      const button = player.querySelector(".chat-audio-play");
      const tile = el.getBoundingClientRect();
      const bounds = player.getBoundingClientRect();
      const control = button.getBoundingClientRect();
      const wave = player.querySelector(".chat-audio-track").getBoundingClientRect();
      const inside = (a, b) => a.left >= b.left - 1 && a.right <= b.right + 1 &&
        a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
      return control.width > 0 && control.height > 0 &&
        inside(control, bounds) && inside(control, tile) &&
        inside(wave, bounds) && inside(control, wave) &&
        Math.abs(control.x+control.width/2-wave.x-wave.width/2)<2 &&
        Math.abs(control.y+control.height/2-wave.y-wave.height/2)<2;
    });
    assert.ok(await audioControlFits(), "audio play button stays inside its thumbnail");
    assert.ok(await audioPlay.evaluate(el => el.classList.contains("chat-audio-center")), "audio has a central transport");
    // Simulate short tiles next to wide photographs in mixed attachment groups.
    // The control remains inside the tile even when the decorative wave shrinks.
    for (const [width, height] of [[48, 36], [70, 52], [100, 64], [120, 80], [160, 100], [200, 140]]) {
      await audioVisual.evaluate((el, [w, h]) => {
        el.style.width = w + "px";
        el.style.height = h + "px";
      }, [width, height]);
      assert.ok(await audioControlFits(), "audio control fits a " + width + "x" + height + " tile");
    }
    await audioVisual.evaluate(el => {
      el.style.removeProperty("width");
      el.style.removeProperty("height");
    });
    const beforeAudio = await audioVisual.boundingBox();
    const wave = audioVisual.locator(".chat-audio-wave");
    const beforeWave = await wave.boundingBox();
    assert.ok(await wave.evaluate(el => getComputedStyle(el,"::before").backgroundImage.includes("/audio-orbit.svg")),
      "idle audio displays the branded static sphere");
    assert.equal(await wave.locator("canvas").count(),0,"idle cards do not allocate animation canvases");
    await wave.evaluate(el => { window.inlineWave = el; });
    await audioPlay.click();
    await page.waitForFunction(() => {
      const audio = document.querySelector("audio.chat-inline-audio");
      return audio && audio.currentTime > .1 && !audio.paused;
    });
    assert.equal(await page.locator("dialog.chat-gallery-viewer[open]").count(), 0);
    const afterAudio = await audioVisual.boundingBox();
    assert.ok(Math.abs(beforeAudio.width - afterAudio.width) < 2 && Math.abs(beforeAudio.height - afterAudio.height) < 2);
    assert.deepEqual(await wave.boundingBox(), beforeWave, "wave stays in place beside native playback");
    assert.ok(await wave.evaluate(el => el === window.inlineWave), "the original wave remains mounted");
    const nativeAudio = audioVisual.locator("audio.chat-inline-audio");
    const center = audioVisual.locator(".chat-audio-center");
    assert.ok(await center.isVisible(), "central pause control remains visible");
    await page.waitForFunction(()=>document.querySelector(".chat-audio-center[data-playing]"));
    const timeline = audioVisual.locator(".chat-audio-timeline");
    assert.ok((await timeline.boundingBox()).y >= beforeWave.y+beforeWave.height-1, "seek row is below the orbit");
    await page.waitForFunction(()=>document.querySelector(".is-inline-audio-active .chat-audio-timeline input:not(:disabled)"));
    const animated = () => wave.evaluate(el => el.hasAttribute("data-audio-running"));
    await page.waitForFunction(() => Number(document.querySelector(".is-inline-audio-playing .chat-audio-wave")?.dataset.audioLevel) > .05);
    assert.equal(await animated(), true);
    assert.equal(await wave.locator("canvas").count(),1,"one real audio analyser canvas");
    await center.click();
    await page.waitForFunction(() => !document.querySelector(".is-inline-audio-playing"));
    assert.equal(await animated(), false, "native pause stops the waveform");
    await center.click();
    await page.waitForFunction(() => document.querySelector(".is-inline-audio-playing .chat-audio-wave")?.hasAttribute("data-audio-running"));
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.waitForFunction(() => !document.querySelector(".chat-audio-wave[data-audio-running]"));
    assert.equal(await animated(), false, "reduced motion preference disables audio visualization");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    assert.ok(await center.evaluate(el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    }));
    await nativeAudio.evaluate(el=>el.pause());
    await page.waitForFunction(()=>{
      const audio=document.querySelector("audio.chat-inline-audio");
      return audio && audio.paused && audio.seekable.length > 0 &&
        audio.seekable.end(audio.seekable.length-1) >= audio.duration*.4;
    },null,{timeout:5000});
    // Exercise the real enabled range control, not the native audio API.
    await timeline.locator("input").fill("400");
    await page.waitForFunction(()=>{
      const audio=document.querySelector("audio.chat-inline-audio");
      return audio && !audio.seeking && Math.abs(audio.currentTime-audio.duration*.4)<.15;
    },null,{timeout:5000}).catch(async error=>{
      const state=await nativeAudio.evaluate(el=>({
        currentTime:el.currentTime,duration:el.duration,seeking:el.seeking,
        readyState:el.readyState,networkState:el.networkState,
        seekable:Array.from({length:el.seekable.length},(_,i)=>[el.seekable.start(i),el.seekable.end(i)]),
        range:el.closest(".chat-audio-player").querySelector("input").value,
      }));
      throw new Error("Audio range seek did not settle: "+JSON.stringify(state),{cause:error});
    });
    await playButton.click();
    await gallery.locator("video.chat-inline-video").waitFor();
    assert.equal(await gallery.locator("audio.chat-inline-audio").count(), 0, "starting video releases inline audio");
    await page.waitForFunction(() => document.querySelector("video.chat-inline-video")?.ended);
    await audioPlay.click();
    assert.equal(await gallery.locator("video.chat-inline-video").count(), 0, "starting audio releases the previous video");
    await gallery.locator("audio.chat-inline-audio").waitFor({ state: "attached" });
    await page.waitForFunction(() => document.querySelector("audio.chat-inline-audio")?.ended);
    const audioReplay = gallery.locator("audio.chat-inline-audio");
    await audioReplay.evaluate(el => { window.audioReplay = el; window.audioReplaySource = el.getAttribute("src"); });
    assert.equal(await animated(), false, "ended audio stops the waveform");
    await audioReplay.evaluate(el => el.play());
    await page.waitForFunction(() => !window.audioReplay.paused && window.audioReplay.currentTime > .1);
    assert.ok(await audioReplay.evaluate(el => el === window.audioReplay && el.getAttribute("src") === window.audioReplaySource),
      "audio replay keeps its native player and source");
    await timeline.locator("input").evaluate(el=>{el.value=String(2.15/3*1000);el.dispatchEvent(new Event("input",{bubbles:true}));});
    await page.waitForFunction(() => window.audioReplay.currentTime > 2.2 &&
      !window.audioReplay.ended && document.querySelector(".chat-audio-wave[data-audio-running]")?.dataset.audioLevel === "0.000",
      null, { timeout:5000 });
    await audioReplay.dispatchEvent("keydown", { key: "Escape" });
    assert.ok(await audioPlay.isVisible(), "explicit dismissal restores audio preview");

    for (const [name, tag] of [["audio.mp3", "audio"], ["clip.mp4", "video"]]) {
      await gallery.getByRole("button", { name: "Открыть файл: " + name, exact: true }).click({ position: { x: 16, y: 16 } });
      const mediaDialog = page.getByRole("dialog", { name, exact: true });
      await mediaDialog.locator(tag).waitFor({ state:tag==="audio"?"attached":"visible" });
      // Opening the original surface previews either media type paused.
      assert.equal(await mediaDialog.locator(tag).evaluate(el => el.paused), true);
      await mediaDialog.getByRole("link", { name: "Скачать файл: " + name, exact: true }).waitFor();
      await mediaDialog.getByRole("button", { name: "Закрыть медиа" }).click();
      await mediaDialog.waitFor({ state: "hidden" });
    }
    const sidebar = page.getByRole("separator", { name: "Ширина навигации" });
    const list = page.getByRole("separator", { name: "Ширина списка диалогов" });
    const topbar = page.getByRole("separator", { name: "Высота верхней панели" });
    const composer = page.getByRole("separator", { name: "Высота поля сообщения" });
    const width = selector => page.locator(selector).evaluate(el => el.getBoundingClientRect().width);
    const height = selector => page.locator(selector).evaluate(el => el.getBoundingClientRect().height);
    const before = await width(".sidebar");
    // Hit testing the actual gaps, not just keyboard-accessible handles.
    for (const [separator, cursor] of [[sidebar, "col-resize"], [list, "col-resize"], [topbar, "row-resize"], [composer, "row-resize"]]) {
      assert.equal(await separator.getAttribute("title"), null);
      for (const pseudo of ["::before", "::after"]) {
        assert.equal(await separator.evaluate((el, part) => getComputedStyle(el, part).content, pseudo), "none");
      }
      const hits = await separator.evaluate(el => {
        const rect = el.getBoundingClientRect();
        const vertical = el.getAttribute("aria-orientation") === "vertical";
        const points = size => [1, size / 2, size - 1];
        return points(vertical ? rect.height : rect.width).flatMap(along =>
          points(vertical ? rect.width : rect.height).map(across => {
          const x = rect.left + (vertical ? across : along);
          const y = rect.top + (vertical ? along : across);
          const target = document.elementFromPoint(x, y);
          return { hit: target === el, cursor: target && getComputedStyle(target).cursor };
        }));
      });
      assert.deepEqual(hits, Array.from({ length: 9 }, () => ({ hit: true, cursor })));
      const box = await separator.boundingBox();
      assert.ok((cursor === "row-resize" ? box.height : box.width) >= 16);
    }
    const gaps = await page.evaluate(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect();
      const left = rect(".chat-list"), right = rect(".chat-detail"), listHandle = rect('[data-panel="chat-list"]');
      const composer = rect(".chat-composer"), composerHandle = rect('[data-panel="composer"]');
      const nav = rect(".sidebar"), navHandle = rect('[data-panel="sidebar"]');
      const topbar = rect(".topbar"), topHandle = rect('[data-panel="topbar"]');
      const bodyTop = Math.min(left.top, right.top);
      const messages = rect(".chat-detail > .messages");
      const centerX = r => (r.left + r.right) / 2;
      const centerY = r => (r.top + r.bottom) / 2;
      return { list: Math.abs(centerX(listHandle) - (left.right + right.left) / 2) < 1,
        sidebar: Math.abs(centerX(navHandle) - (nav.right + left.left) / 2) < 1,
        topbar: Math.abs(centerY(topHandle) - (topbar.bottom + bodyTop) / 2) < 1,
        composer: Math.abs(centerY(composerHandle) - (messages.bottom + composer.top) / 2) < 1 };
    });
    assert.deepEqual(gaps, { list: true, sidebar: true, topbar: true, composer: true });
    const checkPanel = async page => {
      const detail = page.locator(".chat-detail");
      await detail.locator(".chat-head").waitFor();
      return detail.evaluate(el => {
        const s = getComputedStyle(el), rect = el.getBoundingClientRect();
        const head = el.querySelector(".chat-head").getBoundingClientRect();
        const messages = el.querySelector(".messages").getBoundingClientRect();
        const composer = el.querySelector(".chat-composer").getBoundingClientRect();
        return { radius: s.borderTopLeftRadius, border: s.borderTopWidth, background: s.backgroundColor,
          contained: head.top >= rect.top && messages.top >= head.bottom &&
            composer.bottom <= rect.bottom + 1 && messages.bottom <= composer.top };
      });
    };
    const adminFrame = await checkPanel(page);
    assert.ok(parseFloat(adminFrame.radius) >= 12 && adminFrame.border === "1px" && adminFrame.contained);
    const handle = await sidebar.boundingBox();
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2 + 40, handle.y + handle.height / 2, { steps: 8 });
    assert.ok(Math.abs(await width(".sidebar") - before) < 2, "drag only moves the guide");
    assert.equal(await page.locator(".panel-resize-guide").count(), 1);
    await page.waitForFunction(({ x }) => {
      const guide = document.querySelector(".panel-resize-guide")?.getBoundingClientRect();
      return guide && Math.abs(guide.left + guide.width / 2 - x) < 1;
    }, { x: handle.x + handle.width / 2 + 40 });
    await page.mouse.up();
    assert.equal(await page.locator(".panel-resize-guide").count(), 0);
    assert.equal(await sidebar.evaluate(el => el.hasAttribute("data-dragging")), false);
    assert.ok(await width(".sidebar") > before + 30);
    assert.equal(await page.locator(".sidebar .brand").innerText(), "UknowSchool");
    assert.equal(await page.locator(".sidebar .brand").evaluate(el => getComputedStyle(el).flexDirection), "column");
    const abortHandle = await sidebar.boundingBox();
    await page.mouse.move(abortHandle.x + abortHandle.width / 2, abortHandle.y + abortHandle.height / 2);
    await page.mouse.down();
    await page.mouse.move(abortHandle.x + abortHandle.width / 2 + 20, abortHandle.y + abortHandle.height / 2);
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".panel-resize-guide").count(), 0);
    await page.mouse.up();
    const beforeBlur = await width(".sidebar");
    await page.mouse.move(abortHandle.x + abortHandle.width / 2, abortHandle.y + abortHandle.height * .2);
    await page.mouse.down();
    await page.mouse.move(abortHandle.x + abortHandle.width / 2 + 25, abortHandle.y + abortHandle.height * .2);
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    assert.equal(await page.locator(".panel-resize-guide").count(), 0);
    await page.mouse.up();
    assert.equal(await width(".sidebar"), beforeBlur);
    // Drag from the actual endpoints, including corners near the frames.
    for (const [separator, selector, vertical, reverse] of [
      [sidebar, ".sidebar", true, false],
      [list, ".chat-list", true, false],
      [topbar, ".topbar", false, false],
      [composer, ".chat-composer textarea", false, true],
    ]) {
      const dimension = vertical ? width : height;
      const initial = await dimension(selector);
      for (const [end, delta] of [[false, 12], [true, -12]]) {
        const rect = await separator.boundingBox();
        const x = rect.x + (end ? rect.width - 1 : 1);
        const y = rect.y + (end ? rect.height - 1 : 1);
        const distance = reverse ? -delta : delta;
        const previous = await dimension(selector);
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + (vertical ? distance : 0), y + (vertical ? 0 : distance), { steps: 3 });
        await page.mouse.up();
        assert.ok(Math.abs((await dimension(selector)) - previous - delta) < 3, "gap drag updates the requested pane");
        assert.equal(await page.locator(".panel-resize-guide").count(), 0);
      }
      assert.ok(Math.abs(await dimension(selector) - initial) < 3);
      // Overshoot both limits and reverse by only 12px. There must be no
      // pointer dead zone, regardless of how far beyond the limit it went.
      for (const [key, outward] of [["Home", -1], ["End", 1]]) {
        await separator.press(key);
        const limit = await dimension(selector);
        const rect = await separator.boundingBox();
        const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
        const sign = outward * (reverse ? -1 : 1);
        const move = distance => page.mouse.move(x + (vertical ? distance : 0), y + (vertical ? 0 : distance));
        await page.mouse.move(x, y);
        await page.mouse.down();
        await move(sign * 24);
        await move(sign * 12);
        await page.mouse.up();
        assert.ok(Math.abs(await dimension(selector) - limit + outward * 12) < 3,
          key + ": reverse direction immediately after overshoot");
      }
      // Restore the original size so later geometry and persistence checks
      // start from the same layout.
      await separator.press("Home");
      const rect = await separator.boundingBox();
      const distance = (initial - await dimension(selector)) * (reverse ? -1 : 1);
      const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + (vertical ? distance : 0), y + (vertical ? 0 : distance));
      await page.mouse.up();
      assert.ok(Math.abs(await dimension(selector) - initial) < 3);
    }
    const listBefore = await width(".chat-list");
    await list.press("ArrowRight");
    assert.ok(await width(".chat-list") > listBefore + 5);
    const topBefore = await height(".topbar");
    await topbar.press("ArrowDown");
    assert.ok(await height(".topbar") > topBefore + 5);
    const inputBefore = await height(".chat-composer textarea");
    await composer.press("ArrowUp");
    assert.ok(await height(".chat-composer textarea") > inputBefore + 5);
    assert.ok(await aligned(), "gallery must remain aligned after resizing");
    assert.ok(await contours(), "resize keeps previews fitted to the mosaic");
    assert.ok(await filledRows(), "resizing keeps every desktop row filled");
    const stored = await page.evaluate(() => localStorage.getItem("uknowapp-panel-size:v1:sidebar"));
    assert.ok(Number(stored) > before);
    await page.reload();
    await page.locator(".chat-item").first().waitFor();
    assert.ok(Math.abs(await width(".sidebar") - Number(stored)) < 2);
    // The restored selected dialog may still be loading after the list appears.
    // Avoid clicking it during that transition (which can close the dialog).
    if (!await page.locator(".chat-item.selected").count()) {
      await page.locator(".chat-item").first().click();
    }
    await gallery.waitFor();
    await sidebar.dblclick();
    assert.equal(await page.evaluate(() => localStorage.getItem("uknowapp-panel-size:v1:sidebar")), null);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await sidebar.isVisible(), false);
    assert.equal(await list.isVisible(), false);
    assert.equal(await composer.isVisible(), false);
    assert.ok(await page.locator(".composer-send").evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.width >= 110 && r.width > r.height * 2 && getComputedStyle(el.querySelector("span")).display !== "none";
    }), "mobile send button stays wide and labelled");
    assert.equal(await page.locator(".school-label").count(), 0);
    assert.equal(await gallery.evaluate(el => getComputedStyle(el).display), "flex");
    assert.ok(await aligned(), "mobile cards retain the same vertical grid");
    assert.ok(await groupMetadataAligned(), "mobile group time remains right-aligned without an attachment count");
    await checkGroupDelivery();
    assert.equal(await gallery.locator(".chat-attachment-size").count(), 0);
    const compactCards = () => gallery.locator(".chat-attachment-item").evaluateAll(tiles =>
      tiles.every(tile => {
        const card = tile.getBoundingClientRect();
        const visual = tile.querySelector(".chat-attachment-visual").getBoundingClientRect();
        const style = getComputedStyle(tile);
        const inset = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) +
          parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
        return visual.height > 0 && Math.abs(card.height - visual.height - inset) < 3;

      }));
    assert.ok(await compactCards(), "mobile gallery has no empty stretched card area");
    assert.ok(await contours(), "mobile thumbnails retain original contours");
    await videoTile.scrollIntoViewIfNeeded();
    await videoTile.locator(".chat-video-poster img").waitFor();
    await page.waitForFunction(() => document.querySelector(".chat-video-poster img")?.naturalWidth > 0);
    assert.ok(await videoTile.locator(".chat-video-poster img").evaluate(img => {
      const rect = img.getBoundingClientRect(), slot = img.closest(".chat-attachment-visual").getBoundingClientRect();
      return getComputedStyle(img).objectFit === "contain" &&
        Math.abs(rect.width - slot.width) < 2 && Math.abs(rect.height - slot.height) < 2;
    }), "portrait poster fits the mobile slot");
    for (const width of [320, 375, 390, 430, 704, 760, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.waitForFunction(() => {
        const el = document.querySelector(".chat-attachment-grid");
        const bounds = el.getBoundingClientRect();
        const tiles = [...el.children].map(card => card.getBoundingClientRect());
        return tiles.length > 4 && tiles.every(tile => tile.left >= bounds.left - 1 && tile.right <= bounds.right + 1) &&
          new Set(tiles.map(tile => Math.round(tile.top))).size > 1 &&
          getComputedStyle(el).flexWrap === "wrap" && el.scrollWidth <= el.clientWidth + 1;
      });
      assert.ok(await aligned(), "large mobile albums wrap in aligned rows");
      assert.ok(await intrinsicWidths(), "mobile cards retain their original aspect ratios");
      assert.ok(await audioControlFits(), "mobile audio play button stays within its thumbnail at " + width + "px");
    }
    assert.equal(await page.getByRole("link", { name: "Скачать все" }).count(), 1);
    assert.equal(await gallery.locator(".chat-attachment-actions").count(), 0);
    assert.equal(await gallery.locator(".chat-attachment-footer").count(), 0);
    assert.equal(await gallery.locator(".message-topline .chat-media-download").count(), 0);
    assert.equal(await gallery.locator(".chat-attachment-item > .message-content > .message-topline").count(), 0);
    assert.ok(await aligned(), "previews fill the card without a reserved action row");
    const textPreview = gallery.locator(".chat-attachment-item").filter({ has: page.locator('.chat-attachment-visual [download="notes.txt"]') }).locator(".chat-document-preview");
    await textPreview.scrollIntoViewIfNeeded();
    await textPreview.locator(".chat-document-lines").waitFor();
    assert.ok(await textPreview.evaluate(el => el.scrollHeight > el.clientHeight), JSON.stringify(await textPreview.evaluate(el => ({
      scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, lines: el.textContent, display: getComputedStyle(el).display,
      overflow: getComputedStyle(el).overflow, textPreview: el.dataset.textPreview,
    }))));
    await textPreview.evaluate(el => { el.scrollTop = el.scrollHeight; });
    assert.ok(await textPreview.evaluate(el => el.scrollTop > 0));
    const audioTile = gallery.locator(".chat-attachment-item").filter({ has: page.locator('.chat-attachment-visual [download="audio.mp3"]') });
    assert.ok(await audioTile.locator(".chat-audio-player").evaluate(el =>
      Math.abs(el.getBoundingClientRect().height - el.closest(".chat-attachment-visual").getBoundingClientRect().height) < 2));
    const videoSurface = videoTile.locator(".chat-media-open");
    await nativeFileLink(videoSurface, "clip.mp4");
    await nativeFileLink(videoTile.locator(".chat-media-open-play"), "clip.mp4");
    await nativeFileLink(audioTile.locator(".chat-media-open"), "audio.mp3");
    await nativeFileLink(audioTile.locator(".chat-audio-play"), "audio.mp3");
    await nativeFileLink(textPreview, "notes.txt");
    assert.equal(await page.locator("dialog.chat-gallery-viewer[open]").count(), 0);
    const verifyRotation = async viewer => {
      const rotate = viewer.getByRole("button", { name: "Повернуть на 90° по часовой стрелке" });
      const stage = viewer.locator(".chat-viewer-stage");
      const original = await stage.boundingBox();
      const controls = await rotate.boundingBox();
      assert.ok(controls.x < original.x + 60 && controls.y > original.y + original.height - 100);
      for (const turn of [1, 2, 3, 0]) {
        await rotate.tap();
        await viewer.locator(`.chat-viewer-stage[data-turns="${turn}"]`).waitFor();
        const rect = await stage.boundingBox();
        for (const key of ["x", "y", "width", "height"])
          assert.ok(Math.abs(rect[key] - original[key]) < 2, `rotation ${turn} moved ${key}`);
        assert.deepEqual(await rotate.boundingBox(), controls);
        assert.ok(await viewer.evaluate(el =>
          [...el.querySelectorAll(".modal-head > button, .chat-viewer-rotate, .chat-media-download")].every(button => {
            const box = button.getBoundingClientRect();
            return button.contains(document.elementFromPoint(box.x + box.width/2, box.y + box.height/2));
          })), "rotated content must not capture toolbar taps");
      }
    };
    const verifyViewer = async (viewer, body) => {
      const presentation = await viewer.evaluate(el => ({
        documentView:document.documentElement.hasAttribute("data-gallery-document"),
        nativeTopLayer:el.matches(":modal"),
        position:getComputedStyle(el).position,
        background:getComputedStyle(el).backgroundColor,
        workspaceInert:document.getElementById("root").inert,
        workspaceDisplay:getComputedStyle(document.getElementById("root")).display,
        workspaceVisibility:getComputedStyle(document.getElementById("root")).visibility,
      }));
      assert.deepEqual(presentation, {
        documentView:true, nativeTopLayer:false, position:"relative",
        background:"rgba(0, 0, 0, 0)", workspaceInert:true,
        workspaceDisplay:"none", workspaceVisibility:"hidden",
      }, "browser gallery owns document flow and releases the previous sticky edge");
      const edges = await viewer.evaluate(el => {
        const d = el.getBoundingClientRect();
        const head = el.querySelector(".modal-head").getBoundingClientRect();
        const foot = el.querySelector(".chat-viewer-toolbar").getBoundingClientRect();
        const close = el.querySelector(".modal-head > .ui-icon-button").getBoundingClientRect();
        const title = el.querySelector(".chat-viewer-accessible-title");
        const bounds = title.getBoundingClientRect();
        const hiddenTitle = getComputedStyle(title).clipPath === "inset(50%)" &&
          bounds.width <= 1 && bounds.height <= 1 && !title.querySelector("a");
        const download = el.querySelector(".chat-viewer-toolbar .chat-media-download").getBoundingClientRect();
        return { top: head.top - d.top, bottom: d.bottom - foot.bottom,
          right: d.right - close.right, left: head.left - d.left, hiddenTitle,
          aligned: Math.abs(close.right - download.right) < 1 };
      });
      const stylesMatch = await viewer.evaluate(el => {
        const close = el.querySelector(".modal-head > .ui-icon-button");
        const actions = [...el.querySelectorAll(".chat-attachment-actions > :is(button, a)")];
        const keys = ["width", "height", "borderRadius", "borderWidth", "borderColor", "padding"];
        const style = getComputedStyle(close);
        return actions.every(action => keys.every(key => getComputedStyle(action)[key] === style[key]));
      });
      assert.ok(stylesMatch, "close and file actions have identical surfaces");
      // Opening a modal never focuses an interactive control. An explicit
      // keyboard move still reaches a real control with a visible focus ring.
      const close = viewer.locator(".modal-head > .ui-icon-button");
      if (await viewer.evaluate(el => !el.contains(document.activeElement))) throw new Error("Focus escaped modal");
      await page.keyboard.press("Tab");
      await close.focus();
      const focus = await close.evaluate(el => {
        const probe = document.createElement("span");
        probe.style.color = "var(--ui-focus-color)";
        el.parentElement.append(probe);
        const expected = getComputedStyle(probe).color;
        probe.remove();
        const style = getComputedStyle(el);
        return { visible: el.matches(":focus-visible"), outline: style.outlineColor, expected, shadow: style.boxShadow };
      });
      if (focus.visible) {
        assert.equal(focus.outline, focus.expected, "viewer keyboard focus uses the neutral palette");
        assert.equal(focus.shadow, "none", "viewer focus never paints a second glow");
      }
      assert.ok(edges.hiddenTitle, "filename is accessible but not visibly rendered");
      assert.ok(Math.abs(edges.top - edges.bottom) < 1, JSON.stringify(edges));
      assert.ok(Math.abs(edges.left - edges.right) < 1, JSON.stringify(edges));
      assert.ok(edges.aligned && edges.top >= 8 && edges.right >= 8, "corner controls align with the safe margin");
      const geometry = await viewer.evaluate((el, selector) => {
        const dialog = el.getBoundingClientRect();
        const content = el.querySelector(selector).getBoundingClientRect();
        const stage = el.querySelector(".chat-viewer-stage").getBoundingClientRect();
        const head = el.querySelector(".modal-head").getBoundingClientRect();
        const footer = el.querySelector(".chat-viewer-toolbar").getBoundingClientRect();
        const strip = el.querySelector(".chat-viewer-file-strip")?.getBoundingClientRect();
        const download = el.querySelector(".chat-viewer-toolbar .chat-media-download").getBoundingClientRect();
        const style = getComputedStyle(el);
        const outer = ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"]
          .reduce((sum, key) => sum + parseFloat(style[key]), 0);
        const gap = parseFloat(style.rowGap);
        return { width: dialog.width, height: dialog.height, contentWidth: content.width,
          contentHeight: content.height, stageHeight: stage.height, headHeight: head.height,
          footerHeight: footer.height, stripHeight: strip?.height || 0, downloadHeight: download.height,
          outer, gap, viewportWidth: innerWidth, viewportHeight: innerHeight };
      }, body);
      assert.ok(geometry.width >= geometry.viewportWidth - 2, JSON.stringify(geometry));
      assert.ok(geometry.height >= geometry.viewportHeight - 2, JSON.stringify(geometry));
      const compact = await viewer.evaluate((el, selector) => {
        const node = el.querySelector(selector);
        return node.matches('[data-selectable-text="true"], .chat-audio-viewer');
      }, body);
      if (!compact) assert.ok(geometry.contentWidth >= geometry.width - 14, JSON.stringify(geometry));
      // Overlay controls must not consume any of the image or document area.
      const expectedStage = geometry.height - geometry.outer;
      assert.ok(geometry.headHeight <= 45, JSON.stringify(geometry));
      assert.ok(geometry.downloadHeight >= 43 && geometry.downloadHeight <= 45, JSON.stringify(geometry));
      assert.ok(geometry.stripHeight <= 60, JSON.stringify(geometry));
      assert.ok(geometry.footerHeight <= geometry.downloadHeight + geometry.stripHeight +
        (geometry.stripHeight ? 4 : 0) + 1, JSON.stringify(geometry));
      assert.ok(Math.abs(geometry.stageHeight - expectedStage) <= 2, JSON.stringify(geometry));
      if (!compact) {
        assert.ok(geometry.contentHeight >= geometry.stageHeight - 2, JSON.stringify(geometry));
        assert.ok(geometry.contentHeight >= geometry.height * .55, JSON.stringify(geometry));
      } else {
        assert.ok(await viewer.evaluate((el, selector) => {
          const content = el.querySelector(selector);
          const r = content.getBoundingClientRect();
          const stage = el.querySelector(".chat-viewer-stage").getBoundingClientRect();
          const style = getComputedStyle(content);
          return r.width > 0 && r.height > 0 &&
            Math.abs((r.left + r.right - stage.left - stage.right) / 2) < 2 &&
            Math.abs((r.top + r.bottom - stage.top - stage.bottom) / 2) < 2 &&
            r.width <= stage.width + 1 && r.height <= stage.height + 1 &&
            parseFloat(style.borderRadius) > 0 && parseFloat(style.borderTopWidth) > 0;
        }, body), "compact text and audio are centered within a rounded frame");
      }
      assert.ok(await viewer.evaluate(el => {
        const d = el.getBoundingClientRect();
        const stage = el.querySelector(".chat-viewer-stage").getBoundingClientRect();
        const footer = el.querySelector("footer").getBoundingClientRect();
        const strip = el.querySelector(".chat-viewer-file-strip");
        const download = el.querySelector(".chat-viewer-toolbar .chat-media-download").getBoundingClientRect();
        const center = rect => (rect.left + rect.right) / 2;
        if (el.querySelector(".chat-viewer-arrow, .chat-viewer-pagination")) return false;
        if (strip) {
          const box = strip.getBoundingClientRect();
          if (Math.abs(center(box) - center(footer)) > 1 || box.bottom > download.top + 1) return false;
          if (strip.scrollWidth <= strip.clientWidth + 1) {
            const track = strip.querySelector(".chat-viewer-file-track");
            const first = track.firstElementChild.getBoundingClientRect();
            const last = track.lastElementChild.getBoundingClientRect();
            if (Math.abs((first.left + last.right) / 2 - center(footer)) > 1) return false;
          }
        }
        if (/Файл\s+\d+\s*\//.test(el.textContent)) return false;
        return Math.abs(stage.top - d.top) < 2 && Math.abs(stage.bottom - d.bottom) < 2 &&
          [...el.querySelectorAll(".chat-viewer-file")].every(button => button.getBoundingClientRect().height >= 43) &&
          [...el.querySelectorAll(".chat-viewer-toolbar .chat-attachment-actions a, .modal-head > button")].every(button => {
          const r = button.getBoundingClientRect();
          return r.width >= 43 && r.height >= 43 && r.left >= d.left && r.right <= d.right + 1 && r.bottom <= d.bottom + 1;
        });
      }), "viewer controls float over the full stage and remain reachable");
    };
    await page.getByRole("button", { name: "Предпросмотр: worksheet.pdf" }).click();
    await dialog.getByAltText("Страница 1", { exact: true }).waitFor();
    await verifyViewer(dialog, ".chat-document-viewer-content");
    await verifyRotation(dialog);
    assert.equal(await dialog.locator(".chat-viewer-arrow, .chat-viewer-pagination").count(), 0, "mobile PDF has no side arrows");
    await dialog.evaluate(el => { window.rotationDocument = el; });
    for (const viewport of [{ width:844, height:390 }, { width:390, height:844 }]) {
      await page.setViewportSize(viewport);
      await page.evaluate(() => window.dispatchEvent(new Event("orientationchange")));
      await page.waitForFunction(() => {
        const el = window.rotationDocument, r = el.getBoundingClientRect();
        return el.open && Math.abs(r.width - innerWidth) < 2 && Math.abs(r.height - innerHeight) < 2;
      });
      assert.equal(await dialog.evaluate(el => el === window.rotationDocument), true);
      await verifyViewer(dialog, ".chat-document-viewer-content");
    }
    await dialog.getByRole("combobox", { name: "Страница PDF" }).selectOption("2");
    await dialog.getByAltText("Страница 2", { exact: true }).waitFor();
    await dialog.getByRole("combobox", { name: "Страница PDF" }).selectOption("1");
    await dialog.getByAltText("Страница 1", { exact: true }).waitFor();
    await nativeFileLink(dialog.locator(".chat-document-viewer-content"), "worksheet.pdf");
    await dialog.getByRole("link", { name: "Скачать файл: worksheet.pdf", exact: true }).waitFor();
    await dialog.getByRole("button", { name: "Закрыть документ" }).click();
    const photo = gallery.locator(".chat-attachment-item").filter({ has: page.locator(".chat-attachment-visual .chat-media-frame") }).locator(".chat-media-frame");
    await photo.scrollIntoViewIfNeeded();
    await page.waitForFunction(() => [...document.querySelectorAll(".chat-attachment-item .chat-media-image")]
      .some(img => img.naturalWidth > 0));
    await photo.click();
    const imageViewer = page.locator("dialog.chat-image-viewer[open]");
    await imageViewer.locator("img").waitFor();
    await page.waitForFunction(() => document.querySelector("dialog[open] img")?.naturalWidth > 0);
    const originalGeometry = await imageViewer.locator("img").evaluate(img => {
      const rect = img.getBoundingClientRect();
      return { width: rect.width, ratio: rect.width / rect.height, natural: img.naturalWidth / img.naturalHeight,
         source: img.currentSrc, pixels: [img.naturalWidth, img.naturalHeight],
        nativeMenu: img.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })) };
    });
    assert.ok(Math.abs(originalGeometry.ratio - originalGeometry.natural) < .02, "native image element retains original aspect ratio");
    assert.equal(originalGeometry.nativeMenu, true, "native long-press is not intercepted");
    assert.deepEqual(originalGeometry.pixels, [48, 27], "viewer decodes the original image dimensions");
    assert.match(originalGeometry.source, /\/506\/media$/);
    assert.doesNotMatch(originalGeometry.source, /preview|blob:/);
    await verifyViewer(imageViewer, ".chat-image-viewer-track");
    await verifyRotation(imageViewer);
    const photoFrameStyle = await imageViewer.locator(".chat-zoom-photo > img").evaluate(el => {
      const style = getComputedStyle(el);
      return { radius: style.borderRadius, outline: style.outline,
        offset: style.outlineOffset };
    });
    assert.equal(photoFrameStyle.radius, "16px", "viewer uses the shared large card radius");
    const photoSurface = imageViewer.locator(".chat-zoom-photo");
    const titleBefore = await imageViewer.locator(".modal-head").boundingBox();
    const stageBefore = await photoSurface.boundingBox();
    await photoSurface.tap();
    await imageViewer.locator(".modal-head > .ui-icon-button").waitFor({ state: "hidden" });
    assert.equal(await imageViewer.locator(".chat-viewer-toolbar").isVisible(), false);
    assert.deepEqual(await photoSurface.boundingBox(), stageBefore, "hiding controls must not resize the original");
    await photoSurface.tap();
    await imageViewer.locator(".modal-head > .ui-icon-button").waitFor({ state: "visible" });
    await photoSurface.evaluate(el => {
      const fire = (type, points) => el.dispatchEvent(new TouchEvent(type, { bubbles:true, cancelable:true,
        touches:points.map(([identifier,clientX,clientY]) => new Touch({identifier,target:el,clientX,clientY})) }));
      fire("touchstart", [[1,140,300],[2,240,300]]);
      fire("touchmove", [[1,90,300],[2,290,300]]);
      fire("touchend", []);
    });
    const firstScale = zoomCurve(Infinity).scale(Math.log(2));
    await page.waitForFunction(width => Math.abs(document.querySelector("dialog[open] .chat-zoom-photo img")?.getBoundingClientRect().width - width) < 1, originalGeometry.width * firstScale);
    const nearest = photoSurface.locator("canvas.chat-photo-nearest");
    await nearest.waitFor();
    assert.ok(await nearest.evaluate(el => !el.getContext("2d").imageSmoothingEnabled &&
      getComputedStyle(el).pointerEvents === "none"), "photo uses nearest-neighbor sampling before the easter egg");
    const pixels = photoSurface.locator("canvas.chat-pixel-logo-surface");
    assert.equal(await pixels.count(), 0, "GPU prepares offscreen before deep zoom");
    const supportsGL = await page.evaluate(() => {
      const gl = document.createElement("canvas").getContext("webgl2");
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
      return Boolean(gl);
    });
    const pinchPixels = (type, gap) => photoSurface.evaluate((el, [type, gap]) => {
      const fire = (type, gap) => el.dispatchEvent(new TouchEvent(type, {
        bubbles:true, cancelable:true,
        touches:gap ? [-1, 1].map((sign, identifier) => new Touch({
          identifier, target:el, clientX:195 + sign * gap, clientY:300,
        })) : [],
      }));
      fire(type, gap);
    }, [type, gap]);
    // Keep both fingers down throughout the transition into the pixel effect.
    const waitPixel = async size => page.waitForFunction(target => {
      const img = document.querySelector(".chat-zoom-photo img");
      return img.getBoundingClientRect().width / img.naturalWidth >= target;
    }, size, { timeout: 4000 });
    await pinchPixels("touchstart", 5);
    await pinchPixels("touchmove", 16);
    await waitPixel(15);
    const inspectEffect = () => pixels.evaluate(el => {
      const gl = el.getContext("webgl2");
      const program = gl.getParameter(gl.CURRENT_PROGRAM);
      const uniform = name => gl.getUniform(program, gl.getUniformLocation(program, name));
      const active = gl.getParameter(gl.ACTIVE_TEXTURE);
      gl.activeTexture(gl.TEXTURE0);
      const nearest = gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER) === gl.NEAREST &&
        gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER) === gl.NEAREST;
      gl.activeTexture(active);
      return { nearest, strength:uniform("strength"), pulse:uniform("pulse"),
        rotation:Array.from(uniform("rotation")), linked:gl.getProgramParameter(program, gl.LINK_STATUS),
        area:el.width * el.height, pointer:getComputedStyle(el).pointerEvents };
    });
    if (supportsGL) {
      await pixels.waitFor({ timeout:5000 });
      assert.equal((await inspectEffect()).strength, 0, "GPU draws plain pixels before logos");
      await pixels.evaluate(el => { window.preparedPixelCanvas = el; });
    }
    await pinchPixels("touchmove", 160);
    await waitPixel(1.49 * Math.max(stageBefore.width, stageBefore.height));
    assert.equal(await photoSurface.locator(".chat-pixel-logo-grid, .chat-pixel-logo").count(), 0);
    if (supportsGL) {
      await pixels.waitFor({ timeout:5000 });
      assert.equal(await photoSurface.locator("canvas").count(), 1, "one active photo renderer");
      assert.ok(await pixels.evaluate(el => el === window.preparedPixelCanvas), "zoom reuses the prewarmed GPU canvas");
      const visual = await inspectEffect();
      assert.ok(visual.linked && visual.nearest && visual.area <= 550000 && visual.pointer === "none");
      assert.equal(visual.strength, 0.5, "GPU caps logo opacity at 50 percent");
      for (const sign of [-1,1]) {
        await page.waitForFunction(sign => {
          const gl = document.querySelector(".chat-pixel-logo-surface")?.getContext("webgl2");
          const program = gl?.getParameter(gl.CURRENT_PROGRAM);
          return program && sign * gl.getUniform(program, gl.getUniformLocation(program, "pulse")) > .022;
        }, sign, { timeout:5000 });
      }
      await page.emulateMedia({ reducedMotion:"reduce" });
      await page.waitForFunction(() => {
        const gl = document.querySelector(".chat-pixel-logo-surface")?.getContext("webgl2");
        const program = gl?.getParameter(gl.CURRENT_PROGRAM);
        return program && gl.getUniform(program, gl.getUniformLocation(program, "pulse")) === 0;
      }, null, { timeout:5000 });
      assert.deepEqual((await inspectEffect()).rotation, [1,0]);
      await page.emulateMedia({ reducedMotion:"no-preference" });
    } else {
      assert.equal(await pixels.count(), 0);
      assert.ok(await nearest.evaluate(el => !el.getContext("2d").imageSmoothingEnabled));
    }
    await pinchPixels("touchmove", 5);
    await pinchPixels("touchend", 0);
    await page.waitForFunction(scale => {
      const img = document.querySelector(".chat-zoom-photo img");
      return Math.abs(img.getBoundingClientRect().width / img.naturalWidth - scale) < 0.01;
    }, firstScale, { timeout:4000 });
    await pixels.waitFor({ state:"detached" });
    await nearest.waitFor();
    assert.equal(await photoSurface.locator("canvas").count(), 1);
    assert.deepEqual(await imageViewer.locator(".modal-head").boundingBox(), titleBefore, "pinch does not scale toolbar");
    await photoSurface.tap();
    await imageViewer.locator(".modal-head > .ui-icon-button").waitFor({ state: "hidden" });
    await photoSurface.tap();
    await imageViewer.locator(".modal-head > .ui-icon-button").waitFor({ state: "visible" });
    assert.deepEqual(await photoSurface.boundingBox(), stageBefore, "zoomed taps leave the viewport stable");
    const closePhoto = imageViewer.getByRole("button", { name: "Закрыть изображение" });
    const closeBounds = await closePhoto.boundingBox();
    const closePoint = { x: closeBounds.x + closeBounds.width / 2, y: closeBounds.y + closeBounds.height / 2 };
    await page.touchscreen.tap(closePoint.x, closePoint.y);
    await imageViewer.waitFor({ state: "hidden" });
    const dispatchTrailingClick = () => page.evaluate(({x,y}) => document.body.dispatchEvent(new MouseEvent("click", {
      bubbles: true, cancelable: true, detail: 1, clientX: x, clientY: y,
    })), closePoint);
    assert.equal(await dispatchTrailingClick(), false, "trailing touch click must not reach the workspace");
    await photo.click();
    await imageViewer.locator("img").waitFor();
    await page.touchscreen.tap(closePoint.x, closePoint.y);
    await imageViewer.waitFor({ state: "hidden" });
    // A real subsequent pointer press must clear the guard even on a hybrid
    // touchscreen device, without waiting for the suppression timer.
    assert.equal(await page.evaluate(({x,y}) => {
      document.body.dispatchEvent(new PointerEvent("pointerdown", {
        bubbles: true, pointerType: "mouse", clientX: x, clientY: y,
      }));
      return document.body.dispatchEvent(new MouseEvent("click", {
        bubbles: true, cancelable: true, detail: 1, clientX: x, clientY: y,
      }));
    }, closePoint), true, "new pointer press must not be suppressed");
    await photo.click();
    await imageViewer.locator("img").waitFor();
    await imageViewer.getByRole("link", { name: "Скачать файл: picture.png", exact: true }).waitFor();
    await imageViewer.evaluate(el => { window.galleryDialog = el; window.galleryToolbar = el.querySelector("footer"); });
    const stage = imageViewer.locator(".chat-viewer-stage");
    const carousel = imageViewer.locator(".chat-viewer-file-strip");
    // The thumbnails themselves scroll, not the native player or toolbar.
    await carousel.evaluate(el => { el.scrollLeft = 0; });
    await page.waitForFunction(() => document.querySelector(".chat-viewer-file-strip").scrollLeft < 1);
    const testEdge = async end => {
      await carousel.evaluate((el, end) => {
        el.scrollLeft = end ? el.scrollWidth - el.clientWidth : 0;
        const track = el.querySelector(".chat-viewer-file-track");
        const fire = (type, x) => {
          const p = new Touch({ identifier: 5, target: el, clientX: x, clientY: 100 });
          el.dispatchEvent(new TouchEvent(type, { bubbles:true, cancelable:true,
            touches: type === "touchend" ? [] : [p], changedTouches:[p] }));
        };
        fire("touchstart", 120);
        fire("touchmove", end ? 30 : 210);
        window.carouselEdge = { transform: track.style.transform, selected: el.querySelector('[aria-current="true"]').title };
        fire("touchend", end ? 30 : 210);
      }, end);
      const edge = await page.evaluate(() => window.carouselEdge);
      assert.match(edge.transform, /translate3d\(.+scaleX\(/);
      assert.equal(edge.selected, "picture.png", "edge stretch does not change the selected attachment");
      await page.waitForFunction(() => {
        const track = document.querySelector(".chat-viewer-file-track");
        return getComputedStyle(track).transform === "none";
      });
    };
    await testEdge(false);
    await testEdge(true);
    // Actual browser touch input, not a synthetic click on the arrow.
    const session = await context.newCDPSession(page);
    const swipe = async direction => {
      const box = await stage.boundingBox();
      const x = box.x + box.width * (direction > 0 ? .8 : .2);
      const y = box.y + box.height * .35;
      await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      for (let step = 1; step <= 6; step++) {
        await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{
          x: x - direction * box.width * .6 * step / 6, y }] });
      }
      await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    await swipe(1);
    await imageViewer.getByRole("heading", { name: "audio.mp3" }).waitFor();
    await imageViewer.locator("audio").waitFor({ state:"attached" });
    // Use the area away from native audio controls.
    await swipe(1);
    await imageViewer.getByRole("heading", { name: "clip.mp4" }).waitFor();
    const nativeVideo = imageViewer.locator("video[controls]");
    await nativeVideo.waitFor();
    await nativeVideo.evaluate(video => { window.immersiveVideo = video; });
    await imageViewer.getByRole("button", { name: "Скрыть элементы управления" }).click();
    await imageViewer.locator(".modal-head > .ui-icon-button").waitFor({ state: "hidden" });
    assert.ok(await nativeVideo.evaluate(video => video === window.immersiveVideo && video.controls));
    await imageViewer.getByRole("button", { name: "Показать элементы управления" }).click();
    await imageViewer.locator(".modal-head > .ui-icon-button").waitFor({ state: "visible" });
    // A native media gesture must not select another attachment. Explicit
    // file selector remains available even when video fills the stage.
    await nativeVideo.evaluate(video => {
      const point = (x) => new Touch({ identifier: 1, target: video, clientX: x, clientY: 100 });
      video.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [point(60)] }));
      video.dispatchEvent(new TouchEvent("touchend", { bubbles: true, changedTouches: [point(250)] }));
    });
    assert.equal(await imageViewer.getByRole("heading", { name: "clip.mp4" }).count(), 1);
    await imageViewer.getByRole("button", { name: "Перейти к вложению: audio.mp3", exact: true }).click();
    await imageViewer.getByRole("heading", { name: "audio.mp3" }).waitFor();
    await swipe(-1);
    await imageViewer.getByRole("heading", { name: "picture.png" }).waitFor();
    assert.equal(await imageViewer.evaluate(el => el === window.galleryDialog && el.querySelector("footer") === window.galleryToolbar), true);
    await session.detach();
    await imageViewer.getByRole("button", { name: "Закрыть изображение" }).click();
    for (const name of ["example.py", "archive.zip", "lesson.docx", "notes.txt"]) {
      await page.getByRole("button", { name: "Предпросмотр: " + name, exact: true }).click();
      const fileViewer = page.getByRole("dialog", { name, exact: true });
      await fileViewer.getByRole("link", { name: "Скачать файл: " + name, exact: true }).waitFor();
      assert.ok(await fileViewer.evaluate(el => document.activeElement === el.querySelector(".dialog-focus-start")), "no default control focus");
      await verifyViewer(fileViewer, ".chat-document-viewer-content");
      if (name !== "archive.zip") {
        const textBody = fileViewer.locator(".chat-document-full-text");
        await textBody.waitFor();
        assert.equal(await fileViewer.locator(".chat-document-viewer-content > small").count(), 0,
          "fullscreen text viewer contains no explanatory lines");
        const selected = await textBody.evaluate(el => {
          const selection = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(el);
          selection.removeAllRanges();
          selection.addRange(range);
          return {
            text: selection.toString(),
            selectable: getComputedStyle(el).userSelect,
            insideLink: Boolean(el.closest("a")),
            contextMenu: el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))
          };
        });
        assert.ok(selected.text.length > 0);
        assert.equal(selected.selectable, "text");
        assert.equal(selected.insideLink, false);
        assert.equal(selected.contextMenu, true);
        await fileViewer.locator(".chat-viewer-stage").evaluate(el => {
          const start = new Touch({ identifier: 1, target: el, clientX: 240, clientY: 100 });
          const end = new Touch({ identifier: 1, target: el, clientX: 60, clientY: 100 });
          el.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [start] }));
          el.dispatchEvent(new TouchEvent("touchend", { bubbles: true, changedTouches: [end] }));
        });
        assert.equal(await fileViewer.getByRole("heading", { name, exact: true }).count(), 1);
        assert.equal(await page.evaluate(() => window.getSelection().toString()), selected.text);
        await page.evaluate(() => window.getSelection().removeAllRanges());
      }
      if (name === "example.py") await page.keyboard.press("Escape");
      else await fileViewer.getByRole("button", { name: "Закрыть документ" }).click();
      await fileViewer.waitFor({ state:"detached" });
      assert.ok(await page.evaluate(() => !document.documentElement.hasAttribute("data-gallery-document") &&
        !document.getElementById("root").inert &&
        getComputedStyle(document.getElementById("root")).visibility === "visible"),
      "closing the document viewer restores the workspace");
    }
    for (const [name, tag] of [["audio.mp3", "audio"], ["clip.mp4", "video"]]) {
      await page.getByRole("button", { name: "Открыть файл: " + name, exact: true }).tap({ position: { x: 16, y: 16 } });
      const mediaViewer = page.getByRole("dialog", { name, exact: true });
      await mediaViewer.locator(tag).waitFor({ state:tag==="audio"?"attached":"visible" });
      assert.ok(await mediaViewer.evaluate(el => document.activeElement === el.querySelector(".dialog-focus-start")), "no control is focused on opening");
      if (tag === "video") assert.ok(await mediaViewer.locator(tag).evaluate(video =>
        video.dispatchEvent(new MouseEvent("contextmenu", { bubbles:true, cancelable:true })) &&
        getComputedStyle(video).webkitTouchCallout !== "none" && !video.closest("a")));
      assert.equal(await mediaViewer.locator(tag).evaluate(el => el.preload), "auto", "active native player buffers progressively");
      if (tag === "video") {
        const video = mediaViewer.locator(tag);
        assert.equal(await video.evaluate(el => el.paused), true, "ordinary video tap opens preview");
        assert.ok(await video.evaluate(el => el.controls && el.playsInline &&
          !el.disablePictureInPicture && !el.hasAttribute("disablepictureinpicture")),
          "viewer uses the same PiP-enabled native video configuration");
        assert.ok(await video.evaluate(el => el.poster.startsWith("blob:") || el.poster.includes("?preview=true")),
          "video has a native poster before the first decoded frame");
        const videoPaint = await video.evaluate(el => ({
          overflow: [el.parentElement, el.closest(".chat-viewer-stage"), el.closest(".chat-video-viewer"), el.closest("dialog")]
            .map(node => ({ className: node.className, overflow: getComputedStyle(node).overflow })),
          frame: { radius: getComputedStyle(el).borderRadius, outline: getComputedStyle(el).outline,
            offset: getComputedStyle(el).outlineOffset },
        }));
        assert.deepEqual(videoPaint.frame, photoFrameStyle, "video and photo share the same rounded frame");
        assert.ok(videoPaint.overflow.every(node => node.overflow === "visible"),
          "native video compositing layer is not clipped by the viewer: " + JSON.stringify(videoPaint));
        await video.evaluate(async el => {
          el.muted = true;
          const frame = new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error("No decoded video frame")), 5000);
            el.requestVideoFrameCallback((_, metadata) => {
              clearTimeout(timeout);
              resolve(metadata);
            });
          });
          // Save the frame promise before pressing the actual initial Play button.
          window.viewerDecodedFrame = frame;
        });
        assert.equal(await mediaViewer.locator(".chat-viewer-start-video").count(), 0, "native video has no extra app play button");
        await video.evaluate(el => el.play());
        await video.evaluate(async el => {
          const metadata = await window.viewerDecodedFrame;
          el.pause();
          if (!metadata.width || !metadata.height || !el.videoWidth) throw new Error("Missing video image");
        });
        await page.waitForFunction(() => {
          const video = document.querySelector("dialog[open] video");
          const slot = video.parentElement.getBoundingClientRect();
          const box = video.getBoundingClientRect();
          const expected = Math.min(slot.width, slot.height * video.videoWidth / video.videoHeight);
          return Math.abs(box.width - expected) < 2 &&
            Math.abs(box.height - expected * video.videoHeight / video.videoWidth) < 2;
        });
        assert.ok(await video.evaluate(el => {
          const box = el.getBoundingClientRect();
          const dialog = el.closest("dialog").getBoundingClientRect();
          return getComputedStyle(el.parentElement).containerType === "normal" &&
            box.width > 0 && box.height > 0 &&
            box.left >= dialog.left && box.right <= dialog.right &&
            document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === el;
        }), "decoded video surface is visible and not covered by app controls");
        assert.equal(await video.evaluate(el => getComputedStyle(el).borderRadius), photoFrameStyle.radius,
          "video keeps the same frame after playback");
      }
      await mediaViewer.getByRole("link", { name: "Скачать файл: " + name, exact: true }).waitFor();
      await mediaViewer.getByRole("link", { name: "Скачать файл: " + name, exact: true }).waitFor();
      await verifyViewer(mediaViewer, ".chat-media-viewer-body");
      await verifyRotation(mediaViewer);
      await mediaViewer.getByRole("button", { name: "Закрыть медиа" }).click();
    }
    includeLaterHistory = true;
    await page.reload();
    await page.locator(".chat-attachment-grid").waitFor();
    await page.getByText("Later message 11", { exact: true }).waitFor();
    await page.waitForFunction(() => {
      const el = document.querySelector(".messages");
      return el && el.scrollHeight > el.clientHeight + 100 && getComputedStyle(el).visibility !== "hidden";
    });
    await page.evaluate(() => {
      window.explicitPlays = 0;
      HTMLMediaElement.prototype.play = function () { window.explicitPlays++; return Promise.resolve(); };
    });
    const playTrigger = page.getByRole("button", { name: "Воспроизвести видео: clip.mp4", exact: true });
    await playTrigger.scrollIntoViewIfNeeded();
    const history = page.locator(".messages");
    // Make the user scroll to an earlier attachment, then remember the
    // exact vertical history position before opening the native player.
    await history.evaluate(el => { el.scrollTop = 0; });
    await page.waitForFunction(() => document.querySelector(".messages").scrollTop < 2);
    await playTrigger.scrollIntoViewIfNeeded();
    assert.ok(await history.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop > 100), "earlier attachment is not at the latest message");
    const beforeViewer = await history.evaluate(el => {
      const row = el.querySelector(".chat-attachment-group");
      return { top: el.scrollTop, offset: row.getBoundingClientRect().top - el.getBoundingClientRect().top };
    });
    const tileBeforePlay = await playTrigger.locator("..").boundingBox();
    await playTrigger.tap();
    const inlinePlayer = gallery.locator("video.chat-inline-video");
    await inlinePlayer.waitFor();
    await page.waitForFunction(() => window.explicitPlays === 1);
    assert.equal(await page.locator("dialog.chat-gallery-viewer[open]").count(), 0, "play starts directly in the chat");
    assert.ok(await inlinePlayer.evaluate(video => {
      const visual = video.closest(".chat-attachment-visual");
      const r = video.getBoundingClientRect(), slot = visual.getBoundingClientRect();
      const oldControls = [...visual.querySelectorAll(".chat-media-open, .chat-media-open-play")];
      return video.controls && video.playsInline && !video.disablePictureInPicture && Math.abs(r.width - slot.width) < 2 &&
        Math.abs(r.top - slot.top) < 2 && Math.abs(r.bottom - slot.bottom) < 2 &&
        !visual.querySelector(".chat-inline-video-toolbar, .chat-inline-video-layer button") &&
        oldControls.every(el => getComputedStyle(el).display === "none") &&
        getComputedStyle(visual.querySelector(".chat-video-preview")).visibility === "hidden" &&
        !video.closest("a");
    }));
    const tileAfterPlay = await inlinePlayer.locator("xpath=ancestor::div[contains(@class,'chat-attachment-visual')][1]").boundingBox();
    assert.ok(Math.abs(tileBeforePlay.width - tileAfterPlay.width) < 2 &&
      Math.abs(tileBeforePlay.height - tileAfterPlay.height) < 2, "inline playback preserves the preview dimensions");
    await inlinePlayer.evaluate(el => { window.finishedInlineVideo = el; window.finishedInlineSource = el.getAttribute("src"); });
    await inlinePlayer.dispatchEvent("ended");
    assert.ok(await inlinePlayer.evaluate(el => el === window.finishedInlineVideo && el.getAttribute("src") === window.finishedInlineSource),
      "completion preserves the native player for replay");
    await inlinePlayer.dispatchEvent("keydown", { key: "Escape" });
    assert.equal(await inlinePlayer.count(), 0, "explicit dismissal releases the video");
    assert.ok(await playTrigger.isVisible(), "dismissal restores the original preview controls");
    // Keep viewer rotation and scroll-restoration regression coverage.
    await gallery.getByRole("button", { name: "Открыть файл: clip.mp4", exact: true }).tap({ position: { x: 16, y: 16 } });
    const playingViewer = page.getByRole("dialog", { name: "clip.mp4", exact: true });
    await playingViewer.locator("video[controls]").waitFor();
    assert.equal(await page.evaluate(() => window.explicitPlays), 1);
    // Supply different intrinsic dimensions to exercise geometry and native
    // presentation event handling for landscape and portrait videos.
    const activeVideo = playingViewer.locator("video[controls]");
    await activeVideo.evaluate(video => { window.rotationVideo = video; window.rotationSource = video.getAttribute("src"); });
    for (const [width, height] of [[160, 90], [90, 160]]) {
      await activeVideo.evaluate((video, dimensions) => {
        Object.defineProperty(video, "videoWidth", { configurable: true, value: dimensions[0] });
        Object.defineProperty(video, "videoHeight", { configurable: true, value: dimensions[1] });
        video.dispatchEvent(new Event("loadedmetadata"));
      }, [width, height]);
      for (const viewport of [{ width:390, height:844 }, { width:844, height:390 }, { width:320, height:568 }, { width:390, height:844 }]) {
        await page.setViewportSize(viewport);
        await history.evaluate(el => {
          // Simulate Safari clamping the background scroller while its
          // system player is presented. It is not a user scroll.
          el.scrollTop = el.scrollHeight;
        });
        await activeVideo.evaluate(video => {
          window.dispatchEvent(new Event("orientationchange"));
          for (const name of ["webkitendfullscreen", "webkitpresentationmodechanged", "fullscreenchange", "leavepictureinpicture"]) {
            video.dispatchEvent(new Event(name));
          }
        });
        await page.waitForFunction(() => {
          const video = document.querySelector("dialog[open] video"), dialog = video.closest("dialog");
          const r = dialog.getBoundingClientRect();
          return Math.abs(r.width - innerWidth) < 2 && Math.abs(r.height - innerHeight) < 2;
        });
        const layout = await activeVideo.evaluate(video => {
          const box = video.getBoundingClientRect(), slot = video.parentElement.getBoundingClientRect();
          const dialog = video.closest("dialog"), stage = dialog.querySelector(".chat-viewer-stage").getBoundingClientRect();
          const expected = Math.min(slot.width, slot.height * video.videoWidth / video.videoHeight);
          return { same: video === window.rotationVideo && video.getAttribute("src") === window.rotationSource,
            fit: Math.abs(box.width - expected) < 2 && Math.abs(box.height - expected * video.videoHeight / video.videoWidth) < 2,
            centered: Math.abs((box.left + box.right - slot.left - slot.right) / 2) < 2 &&
              Math.abs((box.top + box.bottom - slot.top - slot.bottom) / 2) < 2,
            contained: box.top >= stage.top - 1 && box.bottom <= stage.bottom + 1,
            controls: video.controls && video.playsInline,
            plays: window.explicitPlays };
        });
        assert.deepEqual(layout, { same:true, fit:true, centered:true, contained:true, controls:true, plays:1 });
      }
    }
    // Safari can leave a zoomed/panned visual viewport behind after native
    // presentation, even when the layout viewport has returned to portrait.
    await page.evaluate(() => {
      Object.defineProperties(window.visualViewport, {
        scale: { configurable: true, value: 2 },
        width: { configurable: true, value: innerWidth / 2 },
        height: { configurable: true, value: innerHeight / 2 },
        offsetTop: { configurable: true, value: 120 },
      });
      window.visualViewport.dispatchEvent(new Event("resize"));
    });
    await playingViewer.getByRole("button", { name: "Закрыть медиа" }).click();
    assert.equal(await page.locator("dialog.chat-gallery-viewer[open]").count(), 0);
    await page.waitForFunction(() => {
      const root = document.documentElement;
      const shell = document.querySelector(".workspace-shell");
      const sidebar = shell.querySelector(".sidebar");
      const nav = sidebar.querySelector("nav").getBoundingClientRect();
      const bounds = sidebar.getBoundingClientRect();
      const content = shell.querySelector(".content").getBoundingClientRect();
      return !root.style.getPropertyValue("--workspace-viewport-height") &&
        !root.style.getPropertyValue("--workspace-viewport-top") &&
        Math.abs(shell.getBoundingClientRect().height - innerHeight) < 2 &&
        nav.bottom <= bounds.bottom + 1 && content.top >= nav.bottom - 1;
    });
    await page.evaluate(() => {
      for (const key of ["scale", "width", "height", "offsetTop"]) delete window.visualViewport[key];
      window.visualViewport.dispatchEvent(new Event("resize"));
    });
    await page.waitForFunction(before => {
      const el = document.querySelector(".messages"), row = el.querySelector(".chat-attachment-group");
      return Math.abs(el.scrollTop - before.top) < 3 &&
        Math.abs(row.getBoundingClientRect().top - el.getBoundingClientRect().top - before.offset) < 3;
    }, beforeViewer);
    // Exercise genuine browser scroll input after the restoration, rather
    // than a script scroll that is indistinguishable from layout clamping.
    const historyBox = await history.boundingBox();
    await page.mouse.move(historyBox.x + historyBox.width / 2, historyBox.y + historyBox.height / 2);
    await page.mouse.wheel(0, 100000);
    await page.waitForFunction(() => {
      const el = document.querySelector(".messages");
      return el.scrollHeight - el.clientHeight - el.scrollTop < 2;
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole("link", { name: "Скачать все" }).waitFor();
    await photo.click();
    await imageViewer.locator("img").waitFor();
    assert.deepEqual(await imageViewer.boundingBox(), { x: 0, y: 0, width: 1440, height: 900 });
    await imageViewer.locator(".chat-viewer-rotate").click();
    await imageViewer.locator('.chat-viewer-stage[data-turns="1"]').waitFor();
    await imageViewer.evaluate(el => { window.galleryDialog = el; window.galleryToolbar = el.querySelector("footer"); window.galleryTitle = el.querySelector("h2"); });
    await imageViewer.getByRole("button", { name: "Перейти к вложению: audio.mp3", exact: true }).click();
    await imageViewer.locator('.chat-viewer-stage[data-turns="0"]').waitFor();
    await imageViewer.getByRole("heading", { name: "audio.mp3" }).waitFor();
    await imageViewer.getByRole("button", { name: "Перейти к вложению: clip.mp4", exact: true }).click();
    await imageViewer.getByRole("heading", { name: "clip.mp4" }).waitFor();
    await imageViewer.getByRole("button", { name: "Перейти к вложению: audio.mp3", exact: true }).click();
    await imageViewer.getByRole("heading", { name: "audio.mp3" }).waitFor();
    await imageViewer.getByRole("button", { name: "Перейти к вложению: picture.png", exact: true }).click();
    await imageViewer.getByRole("heading", { name: "picture.png" }).waitFor();
    assert.equal(await imageViewer.evaluate(el => el === window.galleryDialog && el.querySelector("footer") === window.galleryToolbar && el.querySelector("h2") === window.galleryTitle), true, "desktop carousel preserves the dialog and toolbar nodes");
    await imageViewer.getByRole("button", { name: "Закрыть изображение" }).click();
    assert.equal(await gallery.locator(".message-topline .chat-media-download").count(), 0);
    // Simulate the iOS installed-app branch without claiming to emulate
    // the actual Photos or Files menu. The browser remains on the chat.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "standalone", { configurable:true, value:true });
      Object.defineProperty(navigator, "platform", { configurable:true, value:"MacIntel" });
      Object.defineProperty(navigator, "maxTouchPoints", { configurable:true, value:5 });
      window.sharedFiles = [];
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = new URL(typeof input === "string" ? input : input.url, location.href);
        if (url.searchParams.get("download") === "true" && window.holdFilePreparation) {
          await new Promise(resolve => { window.releaseFilePreparation = resolve; });
        }
        return originalFetch(input, init);
      };
      Object.defineProperty(navigator, "canShare", { configurable:true, value: ({ files }) => files?.length === 1 });
      Object.defineProperty(navigator, "share", { configurable:true, value: async ({ files }) => {
        if (window.cancelShare) throw new DOMException("Cancelled", "AbortError");
        window.sharedFiles.push({ name: files[0].name, type: files[0].type,
          bytes: [...new Uint8Array(await files[0].arrayBuffer())] });
      } });
    });
    includeLaterHistory = false;
    await page.setViewportSize({ width:390, height:844 });
    await page.reload();
    await gallery.waitFor();
    const iosVideo = gallery.getByRole("button", { name:"Открыть файл: clip.mp4", exact:true });
    await iosVideo.scrollIntoViewIfNeeded();
    await nativeFileLink(iosVideo, "clip.mp4");
    const iosPlay = gallery.getByRole("button", { name:"Воспроизвести видео: clip.mp4", exact:true });
    await nativeFileLink(iosPlay, "clip.mp4");
    assert.equal(await gallery.locator("video, audio").count(), 0);
    // Native menu is not intercepted and the synthetic click following a
    // long press does not accidentally open the viewer.
    await iosVideo.evaluate(el => el.dispatchEvent(new MouseEvent("click", {
      bubbles:true, cancelable:true, button:0, detail:1
    })));
    assert.equal(await page.locator("dialog.chat-gallery-viewer[open]").count(), 0);
    for (const control of [iosPlay, gallery.locator(".chat-audio-play")]) {
      assert.equal(await control.evaluate(el => getComputedStyle(el).backgroundImage), "none",
        "application play controls use ordinary theme styling, not simulated system glass");
    }
    const chatUrl = page.url();
    const groupSave = page.getByRole("link", { name:"Скачать все", exact:true });
    assert.equal(await groupSave.getAttribute("target"), null);
    await page.evaluate(() => { window.holdFilePreparation = true; });
    await groupSave.click();
    const saveDialog = page.getByRole("dialog", { name: /^(Скачивание|Скачено)$/ });
    const shareButton = saveDialog.getByRole("button", { name: "Сохранить", exact: true });
    await shareButton.waitFor();
    const progress = saveDialog.getByRole("progressbar", { name: "Скачивание файла" });
    await progress.waitFor();
    assert.equal(await progress.getAttribute("aria-valuenow"), null, "unknown total has no invented percentage");
    assert.equal(await shareButton.isEnabled(), false);
    assert.equal(await saveDialog.locator("h2").innerText(), "Скачивание");
    assert.equal(await saveDialog.locator(".modal-actions > .btn.ghost").innerText(), "Отмена");
    assert.equal(await saveDialog.evaluate(el => getComputedStyle(el).borderRadius), "12px");
    assert.equal(await saveDialog.locator(".modal-head h2").evaluate(el => getComputedStyle(el).fontSize), "15px");
    assert.ok(await saveDialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().width <= 300));
    assert.equal(await saveDialog.evaluate(el => el.classList.contains("role-student")), true,
      "download palette follows the sender, not the viewing admin");
    assert.ok(await saveDialog.evaluate(el => {
      const dialog = getComputedStyle(el);
      const bubble = getComputedStyle(document.querySelector(".chat-attachment-group.student"));
      return dialog.getPropertyValue("--chat-bubble-base").trim() === bubble.getPropertyValue("--chat-bubble-base").trim()
        && dialog.getPropertyValue("--chat-bubble-border").trim() === bubble.getPropertyValue("--chat-bubble-border").trim()
        && dialog.backgroundImage.startsWith("linear-gradient");
    }));
    assert.equal(await shareButton.evaluate(el => el.getBoundingClientRect().height), 40);
    await saveDialog.getByText("Ожидаем ответ сервера").waitFor();
    assert.doesNotMatch(await saveDialog.innerText(), /Прошло|Прогресс|Скачено/);
    await page.waitForFunction(() => {
      const fill = document.querySelector(".chat-download-dialog .chat-download-progress-fill");
      return fill && getComputedStyle(fill).backgroundColor !== "rgba(0, 0, 0, 0)" &&
        getComputedStyle(fill).animationName === "chat-download-indeterminate" &&
        fill.getAnimations().some(animation => animation.playState === "running");
    }, null, { timeout: 5000 });
    await page.waitForFunction(() => typeof window.releaseFilePreparation === "function");
    await page.evaluate(() => { window.holdFilePreparation = false; window.releaseFilePreparation(); });
    await page.waitForFunction(() => !document.querySelector("dialog.chat-download-dialog .btn.primary").disabled);
    assert.equal(await progress.getAttribute("aria-valuenow"), "100", "ready file fills the bar");
    assert.match(await saveDialog.innerText(), /Средняя скорость/);
    assert.equal(await saveDialog.locator("h2").innerText(), "Скачено");
    assert.equal((await saveDialog.innerText()).match(/Скачено/g)?.length, 1);
    assert.doesNotMatch(await saveDialog.innerText(), /Прошло|Прогресс|Время загрузки/);
    assert.ok(await saveDialog.evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.equal(await page.evaluate(() => window.sharedFiles.length), 0, "fetch does not automatically invoke sharing");
    await page.evaluate(() => { window.cancelShare = true; });
    await shareButton.click();
    await page.waitForFunction(() => !document.querySelector("dialog.chat-download-dialog .btn.primary").disabled);
    assert.equal(await saveDialog.count(), 1, "cancelling native share leaves a closeable dialog");
    await page.evaluate(() => { window.cancelShare = false; });
    await shareButton.click();
    await saveDialog.waitFor({ state: "detached" });
    const archiveDownload = await page.evaluate(() => window.sharedFiles[0]);
    assert.match(archiveDownload.name, /^Attachments \(.+\)\.zip$/);
    assert.equal(archiveDownload.type, "application/zip");
    assert.deepEqual(archiveDownload.bytes, [80,75,5,6,...Array(18).fill(0)]);
    assert.equal(page.url(), chatUrl);
    assert.equal(await gallery.locator(".message-topline .chat-media-download").count(), 0);
    // Simulate stale iOS hit regions independently of the host browser.
    await photo.tap();
    await imageViewer.locator(".chat-zoom-photo img").waitFor();
    assert.ok(await imageViewer.evaluate(el => {
      const root = document.documentElement;
      const style = getComputedStyle(el);
      return root.dataset.galleryDocument === "standalone" && !el.matches(":modal") &&
        style.position === "fixed" && style.backgroundColor === getComputedStyle(root).backgroundColor &&
        style.filter === "none" && style.backdropFilter === "none" &&
        getComputedStyle(document.getElementById("root")).display === "none" &&
        !document.querySelector(".browser-theme-edge");
    }), "installed viewer uses its own viewport surface, without artificial tint strips or blur");
    for (const viewport of [{ width:844, height:390 }, { width:390, height:844 }]) {
      await page.setViewportSize(viewport);
      await page.evaluate(() => window.dispatchEvent(new Event("orientationchange")));
      await page.waitForFunction(()=>{
        const stage=document.querySelector("dialog[open] .chat-viewer-stage");
        return stage && getComputedStyle(stage).transform==="none" &&
          !stage.querySelector("canvas") && window.scrollY===0;
      });
      assert.ok(await imageViewer.evaluate(el=>
        [...el.querySelectorAll(".modal-head > button, .chat-viewer-rotate, .chat-media-download")].every(button=>{
          const r=button.getBoundingClientRect();
          return button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
        })), "native toolbar targets survive viewport rotation without GPU promotion");
    }
    // Emulate status and home indicator insets. The image must still reach
    // both edges while every toolbar action stays in the safe rectangle.
    for (const [width, height, top, right, bottom, left] of [
      [390, 844, 52, 0, 34, 0], [844, 390, 0, 52, 21, 52], [390, 844, 52, 0, 34, 0],
    ]) {
      await page.setViewportSize({ width, height });
      const safe = await page.addStyleTag({ content:
        `:root { --safe-top:${top}px; --safe-right:${right}px; --safe-bottom:${bottom}px; --safe-left:${left}px; }` });
      assert.deepEqual(await imageViewer.locator(".chat-viewer-stage").boundingBox(), { x:0, y:0, width, height });
      assert.ok(await imageViewer.evaluate((el, [top, right, bottom, left]) =>
        [...el.querySelectorAll(".modal-head button, .chat-viewer-rotate, .chat-media-download")].every(button => {
          const box = button.getBoundingClientRect();
          return box.top >= top && box.left >= left && box.right <= innerWidth-right && box.bottom <= innerHeight-bottom;
        }), [top, right, bottom, left]));
      await safe.evaluate(el => el.remove());
    }
    // A delayed click after a native toolbar tap must not toggle the photo.
    const eye = imageViewer.locator(".chat-viewer-chrome-toggle");
    for (let cycle = 0; cycle < 2; cycle++) {
      const box = await eye.boundingBox();
      await eye.tap();
      await imageViewer.locator("footer").waitFor({ state:"hidden", timeout:2500 });
      await imageViewer.locator(".chat-zoom-photo").evaluate((el, box) =>
        el.dispatchEvent(new MouseEvent("click", { bubbles:true, cancelable:true, detail:1,
          clientX:box.x + box.width/2, clientY:box.y + box.height/2 })), box);
      assert.equal(await eye.isVisible(), false);
      await page.touchscreen.tap(195, 422);
      await eye.waitFor({ timeout:2500 });
    }
    const stale = await page.addStyleTag({ content:
      "dialog.chat-gallery-viewer :is(.modal-head, .chat-viewer-toolbar) * { pointer-events:none !important }" });
    const tapThrough = async selector => {
      const button = imageViewer.locator(selector);
      const { x, y } = await button.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return { x:rect.x + rect.width/2, y:rect.y + rect.height/2 };
      });
      assert.ok(await page.evaluate(({ x, y }) =>
        !!document.elementFromPoint(x, y)?.closest(".chat-viewer-stage"), { x, y }));
      await page.touchscreen.tap(x, y);
    };
    // Simulate a body-retargeted tap after rotating both ways. The actual
    // visible eye, not the stale event target, owns the gesture.
    await imageViewer.evaluate(dialog => {
      const r=dialog.querySelector(".chat-viewer-chrome-toggle").getBoundingClientRect();
      const point=new Touch({target:document.body,identifier:41,clientX:r.x+r.width/2,clientY:r.y+r.height/2});
      for (const type of ["touchstart","touchend"]) {
        const event=new TouchEvent(type,{bubbles:true,cancelable:true,touches:type==="touchstart"?[point]:[],changedTouches:[point]});
        document.body.dispatchEvent(event);
        if(type==="touchend" && !event.defaultPrevented) throw Error("Missed body-retargeted control");
      }
    });
    await imageViewer.locator(".chat-viewer-toolbar").waitFor({state:"hidden",timeout:2500});
    await page.touchscreen.tap(195,422);
    await imageViewer.locator(".chat-viewer-toolbar").waitFor();
    // A second failure mode after rotation: clientY is one status bar
    // below the physical touch. The visible eye must still receive the tap
    // when the screen is larger than the usable viewport by a safe inset.
    await imageViewer.evaluate(dialog => {
      Object.defineProperties(screen, {
        width:{ configurable:true, value:innerWidth }, height:{ configurable:true, value:innerHeight+52 },
      });
      try {
        const rect = dialog.querySelector(".chat-viewer-chrome-toggle").getBoundingClientRect();
        const target = dialog.querySelector(".chat-zoom-photo");
        const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
        const point = new Touch({ target, identifier:42, screenX:x, screenY:y, clientX:x, clientY:y + 50 });
        for (const type of ["touchstart", "touchend"]) {
          const event = new TouchEvent(type, { bubbles:true, cancelable:true,
            touches:type === "touchstart" ? [point] : [], changedTouches:[point] });
          target.dispatchEvent(event);
          if (type === "touchend" && !event.defaultPrevented) throw Error("Missed shifted control");
        }
      } finally {
        delete screen.width;
        delete screen.height;
      }
    });
    await imageViewer.locator(".chat-viewer-toolbar").waitFor({ state:"hidden", timeout:3000 });
    await page.touchscreen.tap(195, 422);
    await imageViewer.locator(".chat-viewer-toolbar").waitFor();
    await tapThrough(".chat-viewer-rotate");
    await imageViewer.locator('.chat-viewer-stage[data-turns="1"]').waitFor({ timeout:3000 });
    await tapThrough(".chat-viewer-toolbar .chat-media-download");
    await saveDialog.getByRole("button", { name:"Отмена", exact:true }).tap();
    await tapThrough(".chat-viewer-chrome-toggle");
    await imageViewer.locator(".chat-viewer-toolbar").waitFor({ state:"hidden" });
    await page.touchscreen.tap(195, 422);
    await imageViewer.locator(".chat-viewer-toolbar").waitFor();
    await tapThrough(".modal-head > .ui-icon-button");
    await imageViewer.waitFor({ state:"detached" });
    await stale.evaluate(el => el.remove());
    await iosVideo.press("Enter");
    const iosViewer = page.getByRole("dialog", { name:"clip.mp4", exact:true });
    const iosSave = iosViewer.getByRole("link", { name:"Скачать файл: clip.mp4", exact:true });
    await nativeFileLink(iosSave, "clip.mp4");
    assert.equal(await iosSave.getAttribute("target"), null, "downloads must not open another window");
    assert.equal(await iosViewer.locator(".chat-attachment-actions > *").count(), 1);
    await iosSave.click();
    await saveDialog.waitFor();
    assert.equal(await saveDialog.evaluate(el => el.classList.contains("role-student")), true,
      "viewer download keeps the attachment sender palette");
    await saveDialog.getByRole("button", { name: "Отмена", exact: true }).click();
    await saveDialog.waitFor({ state: "detached" });
    assert.equal(await iosViewer.count(), 1, "cancel returns to the original viewer");
    await iosSave.click();
    await saveDialog.waitFor();
    await page.waitForFunction(() => !document.querySelector("dialog.chat-download-dialog .btn.primary").disabled);
    await shareButton.click();
    await saveDialog.waitFor({ state: "detached" });
    const originalDownload = await page.evaluate(() => window.sharedFiles[1]);
    assert.equal(originalDownload.name, "clip.mp4");
    assert.equal(originalDownload.type, "video/mp4");
    assert.deepEqual(originalDownload.bytes, [1,2,3,4]);
    assert.equal(await iosViewer.count(), 1);
    assert.equal(page.url(), chatUrl);
    await iosViewer.getByRole("button", { name:"Закрыть медиа" }).click();
    assert.equal(await page.locator("dialog.chat-gallery-viewer[open]").count(), 0);
    // Compare the actual rendered chat shell across role-specific CSS bundles.
    for (const profile of [teacher, student]) {
      const roleContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      try {
        await roleContext.addInitScript(() => {
          localStorage.setItem("uknowapp-auth", "1");
          window.EventSource = class extends EventTarget { close() {} };
        });
        const rolePage = await roleContext.newPage();
        await rolePage.route("**/api/**", async route => {
          const url = new URL(route.request().url()), path = url.pathname;
          let json = [];
          if (path === "/api/panel/me") json = { ...profile, permissions: ["dialogs.own", "boards.view"] };
          else if (path === "/api/panel/conversations") json = [participant];
          else if (path === "/api/panel/conversations/7/messages") json = url.searchParams.has("around_id") || url.searchParams.has("first_unread")
            ? { messages: [], has_older: false, has_newer: false, anchor_id: null } : [];
          else if (path === "/api/panel/conversations/7/sync") json = { messages: [], updated_messages: [], deleted_message_ids: [], has_more: false, summary: participant };
          await route.fulfill({ json });
        });
        await rolePage.goto(HOST + "/dialogs");
        await rolePage.locator(".chat-item").first().waitFor();
        if (!await rolePage.locator(".chat-head").count()) await rolePage.locator(".chat-item").first().click();
        await rolePage.locator(".chat-composer").waitFor();
        assert.deepEqual(await checkPanel(rolePage), adminFrame, profile.role + " uses the shared desktop frame");
        await rolePage.setViewportSize({ width: 390, height: 844 });
        if (!await rolePage.locator(".chat-detail").isVisible()) await rolePage.locator(".chat-item").first().click();
        assert.deepEqual(await checkPanel(rolePage), adminFrame, profile.role + " uses the shared mobile frame");
        assert.equal(await rolePage.locator(".panel-resizer:visible").count(), 0);
      } finally { await roleContext.close(); }
    }
    await context.close();
  } finally {
    await browser?.close();
    await new Promise((resolve, reject) => server.httpServer.close(error => error ? reject(error) : resolve()));
  }
});


test("graph-style chat hover keeps message and attachment geometry stable", { timeout: 30000 }, async () => {
  const server = await preview({ plugins: [nativeDownloadFixture()], preview: { host: "127.0.0.1", port: PORT, strictPort: true }, logLevel: "error" });
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.addInitScript(() => {
      localStorage.setItem("uknowapp-auth", "1");
      window.EventSource = class extends EventTarget { close() {} };
    });
    const messages = ["student", "teacher", "admin"].map((role, i) => ({
      id: 700 + i, sender: role, sender_role: role, content_type: "text",
      text: "Stable " + role + " message", created_at: personal.created_at,
    })).concat([0, 1, 2].map(i => ({
      id: 710 + i, sender: "student", sender_role: "student", content_type: "document",
      text: "", created_at: personal.created_at, metadata: { attachment_group: { id: "hover-group", index: i },
        media: { kind: "document", file_name: "file" + i + ".zip", mime_type: "application/zip",
          archive_status: "stored", width: 1080, height: 1920 } },
    }))).concat([{
      id: 720, sender: "student", sender_role: "student", content_type: "document",
      text: "", created_at: personal.created_at, metadata: {
        media: { kind: "document", file_name: "single.zip", mime_type: "application/zip", archive_status: "stored", width: 1080, height: 1920 },
      },
    }]);
    await page.route("**/api/**", async route => {
      const url = new URL(route.request().url()), path = url.pathname;
      let json = [];
      if (path === "/api/panel/me") json = { role:"admin", full_name:"Администратор",
        permissions:["dialogs.observe", "dialogs.own", "structure.view", "users.manage"] };
      else if (path === "/api/panel/conversations") json = [participant];
      else if (path === "/api/admin/overview") json = { teachers: [] };
      else if (path === "/api/panel/conversations/7/messages") json = url.searchParams.has("around_id") || url.searchParams.has("first_unread")
        ? { messages, has_older:false, has_newer:false, anchor_id:700 } : messages;
      else if (path === "/api/panel/conversations/7/sync") json = { messages: [], updated_messages: [], deleted_message_ids: [], has_more:false, summary:participant };
      await route.fulfill({ json });
    });
    await page.goto(HOST + "/dialogs");
    if (!await page.locator(".chat-head").count()) await page.locator(".chat-item").first().click();
    await page.locator(".chat-attachment-grid").waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll(".chat-attachment-item")].every(el => el.style.getPropertyValue("--attachment-tile-width")));
    const single = page.locator(".messages > .chat-single-attachment");
    await single.getByRole("link", { name: "Скачать файл: single.zip" }).waitFor();
    await page.waitForFunction(() => {
      const row = document.querySelector(".chat-single-attachment");
      const tile = row?.querySelector(".chat-attachment-visual");
      if (!row?.style.getPropertyValue("--attachment-tile-width") || !tile) return false;
      const box = tile.getBoundingClientRect();
      return box.height >= 215 && box.height <= 481 &&
        Math.abs(box.width / box.height - .5625) < .02;
    });
    assert.ok(await single.evaluate(el => {
      const time = el.querySelector(".message-time").getBoundingClientRect();
      const info = el.querySelector(".message-detail-btn")?.getBoundingClientRect();
      const download = el.querySelector(".message-tools .chat-media-download").getBoundingClientRect();
      return time.right <= download.left + 1 && (!info || (time.right <= info.left + 1 && info.right <= download.left + 1));
    }), "single attachment follows the shared timestamp/action order");
    assert.ok(await single.evaluate(el => {
      const outer=getComputedStyle(el);
      const frame=el.querySelector(".chat-attachment-visual");
      const inner=getComputedStyle(frame);
      const rim=getComputedStyle(frame,"::after");
      const inset=parseFloat(outer.paddingBottom)+parseFloat(outer.borderBottomWidth);
      return inner.borderRadius==="7px" && rim.borderRadius===inner.borderRadius &&
        outer.borderBottomLeftRadius==="12px" &&
        parseFloat(outer.borderBottomLeftRadius)-parseFloat(inner.borderRadius)===inset &&
        outer.borderBottomLeftRadius===outer.borderBottomRightRadius;
    }), "single attachment corners are concentric at the existing inset");
    const snapshot = el => {
      const rect = node => { const r = node.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; };
      return { bounds: rect(el), tiles: [...el.querySelectorAll(".chat-attachment-item")].map(rect) };
    };
    for (const theme of ["dark-soft", "light"]) {
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      for (const selector of [".messages > .message.student:not(.chat-attachment-group)", ".messages > .message.teacher", ".messages > .message.admin", ".messages > .chat-attachment-group"]) {
        const bubble = page.locator(selector).first();
        await bubble.scrollIntoViewIfNeeded();
        await page.mouse.move(1, 1);
        await page.waitForFunction(selector => getComputedStyle(document.querySelector(selector)).getPropertyValue("--chat-bubble-hover").trim() === "0%", selector);
        const before = await bubble.evaluate(snapshot);
        const fill = await bubble.evaluate(el => getComputedStyle(el).backgroundImage);
        await bubble.hover();
        await page.waitForFunction(selector => getComputedStyle(document.querySelector(selector)).getPropertyValue("--chat-bubble-hover").trim() === "100%", selector);
        assert.deepEqual(await bubble.evaluate(snapshot), before);
        assert.notEqual(await bubble.evaluate(el => getComputedStyle(el).backgroundImage), fill);
        assert.equal(await bubble.evaluate(el => getComputedStyle(el).transitionProperty), "--chat-bubble-hover, border-color");
      }
      const panel = page.locator(".chat-detail");
      const before = await panel.boundingBox();
      await panel.locator(".chat-head").hover();
      await page.waitForFunction(() => {
        const el = document.querySelector(".chat-detail"), probe = document.createElement("span");
        probe.style.color = "var(--graph-panel-hover-bg)";
        el.appendChild(probe);
        const expected = getComputedStyle(probe).color;
        probe.remove();
        return getComputedStyle(el).backgroundColor === expected;
      });
      assert.deepEqual(await panel.boundingBox(), before);
    }
    // Capture the actual desktop paint of both individual attachments and
    // small albums (large mobile albums alone did not cover this regression).
    const attachmentPaint = () => page.locator(
      ".messages > .chat-single-attachment .chat-attachment-visual, .chat-attachment-grid .chat-attachment-visual"
    ).evaluateAll(nodes => nodes.map(node => {
      const style = getComputedStyle(node);
      return { background: style.backgroundColor, image: style.backgroundImage,
        radius: style.borderRadius, border: style.borderWidth, shadow: style.boxShadow };
    }));
    const desktopPaint = {};
    for (const theme of ["dark-soft", "light"]) {
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      desktopPaint[theme] = await attachmentPaint();
      assert.equal(desktopPaint[theme].length, 4);
      assert.ok(desktopPaint[theme].every(style => style.background === "rgba(0, 0, 0, 0)" &&
        style.image === "none"), "desktop thumbnails blend into their message bubbles");
    }
    for (const width of [390, 430, 375, 320, 390, 704]) {
      await page.setViewportSize({ width, height: 844 });
      await page.waitForFunction(() => {
        const gallery = document.querySelector(".chat-attachment-grid");
        const tiles = [...gallery.children].map(card => card.getBoundingClientRect());
        const bounds = gallery.getBoundingClientRect();
        const history = gallery.closest(".messages").getBoundingClientRect();
        return tiles.length === 3 && tiles.every(tile => tile.height >= 135 && tile.height <= 361 &&
          Math.abs(tile.width / tile.height - .5625) < .02 &&
          tile.left >= bounds.left - 1 && tile.right <= bounds.right + 1) &&
          bounds.width <= history.width && gallery.scrollWidth <= gallery.clientWidth + 1 &&
          (innerWidth < 360 || new Set(tiles.map(tile => Math.round(tile.top))).size === 1);
      });
      await page.waitForFunction(() => {
        const row = document.querySelector(".chat-single-attachment");
        const tile = row?.querySelector(".chat-attachment-visual");
        if (!tile) return false;
        const r = row.getBoundingClientRect(), box = tile.getBoundingClientRect();
        return box.height >= 215 && box.height <= 481 &&
          Math.abs(box.width / box.height - .5625) < .02 &&
          Math.abs(box.width - parseFloat(row.style.getPropertyValue("--attachment-tile-width"))) < 2 &&
          r.width - box.width < 12 && box.width <= r.width;
      });
      for (const theme of ["dark-soft", "light"]) {
        await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
        assert.deepEqual(await attachmentPaint(), desktopPaint[theme],
          "individual and grouped thumbnails keep desktop paint at " + width + "px in " + theme);
      }
      const headers = page.locator(".messages > .message > .message-content > .message-topline, .chat-attachment-group-heading");
      assert.ok(await headers.evaluateAll(rows => rows.every(row => {
        const name = row.querySelector(":scope > b");
        const tools = row.querySelector(":scope > .message-tools");
        if (!name || !tools) return true;
        const a = name.getBoundingClientRect(), b = tools.getBoundingClientRect(), r = row.getBoundingClientRect();
        const controls = [...tools.querySelectorAll(":scope > .message-time, :scope > .message-read-status, :scope > .message-detail-btn, :scope > .chat-media-download, :scope > .message-delete-btn")];
        const rects = controls.map(control => control.getBoundingClientRect());
        const glyphs = controls.map(control => {
          if (control.matches("time")) {
            const range = document.createRange();
            range.selectNodeContents(control);
            return range.getBoundingClientRect();
          }
          return control.querySelector("svg").getBoundingClientRect();
        });
        const gaps = glyphs.slice(1).map((glyph, i) => glyph.left - glyphs[i].right);
        return a.width > 0 && a.right <= b.left + 1 &&
          Math.abs((a.top + a.bottom - b.top - b.bottom) / 2) < 2 &&
          b.right <= r.right + 1 &&
          rects.every(rect => Math.abs(rect.height - b.height) < 1 &&
            Math.abs((rect.top + rect.bottom - b.top - b.bottom) / 2) < 1) &&
          glyphs.every(glyph => Math.abs((glyph.top + glyph.bottom - b.top - b.bottom) / 2) < 2) &&
          gaps.every(gap => Math.abs(gap - gaps[0]) < 2);
      })), "author, time and actions stay in one row at " + width + "px");
    }
    await page.setViewportSize({ width:1440, height:900 });
    await page.emulateMedia({ reducedMotion:"reduce" });
    assert.equal(await page.locator(".messages > .message").first().evaluate(el => getComputedStyle(el).transitionDuration), "0s");
    await page.close();
  } finally {
    await browser?.close();
    await new Promise((resolve, reject) => server.httpServer.close(error => error ? reject(error) : resolve()));
  }
});

test("converted RAW photo cards use decoded proportions like PNG cards", {timeout:30000}, async()=>{
  const server=await preview({preview:{host:"127.0.0.1",port:PORT,strictPort:true},logLevel:"error"});
  let browser;
  try {
    browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
    const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    page.setDefaultTimeout(5000);
    await page.addInitScript(()=>{
      localStorage.setItem("uknowapp-auth","1");
      window.EventSource=class extends EventTarget {close(){}};
    });
    const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABgAAAAiCAIAAADK9I5kAAAAKElEQVR4nGNUS4phoAZgooopowaNGjRq0KhBowaNGjRq0KhBowZhAAD0ZwEorSlNJwAAAABJRU5ErkJggg==","base64");
    const messages=[
      ["reference.png","image/png",{width:24,height:34}],
      ["raw-no-size.dng","image/x-adobe-dng",{}],
      ["raw-rotated.dng","application/octet-stream",{width:34,height:24}],
    ].map(([file_name,mime_type,dimensions],i)=>({
      id:801+i,sender:"Ученик",sender_role:"student",content_type:"document",
      created_at:personal.created_at,text:"",metadata:{media:{kind:"document",file_name,mime_type,
        archive_status:"stored",file_size:100,...dimensions}},
    }));
    const requests=[];
    await page.route("**/api/**",async route=>{
      const url=new URL(route.request().url()),path=url.pathname;
      let json=[];
      if(path==="/api/panel/me") json={role:"admin",full_name:"Администратор",
        permissions:["dialogs.observe","dialogs.own","structure.view","users.manage"]};
      else if(path==="/api/panel/conversations") json=[participant];
      else if(path==="/api/admin/overview") json={teachers:[]};
      else if(path==="/api/panel/conversations/7/messages") json=url.searchParams.has("around_id")||url.searchParams.has("first_unread")
        ? {messages,has_older:false,has_newer:false,anchor_id:801}:messages;
      else if(path==="/api/panel/conversations/7/sync") json={messages:[],updated_messages:[],deleted_message_ids:[],has_more:false,summary:participant};
      else if(/\/media$/.test(path)){
        requests.push(path+url.search);
        return route.fulfill({contentType:"image/png",body:png});
      }
      return route.fulfill({json});
    });
    await page.goto(HOST+"/dialogs");
    // A mobile detail panel may already be mounted but hidden. Open the
    // conversation through its list item, as in the other gallery tests.
    await page.locator(".chat-item").first().waitFor({state:"visible"});
    await page.locator(".chat-item").first().click();
    await page.locator(".chat-detail").waitFor({state:"visible"});
    for(const id of [801,802,803]){
      const row=page.locator('[data-view-anchor="message:'+id+'"]');
      await row.scrollIntoViewIfNeeded();
      await row.locator(".chat-media-frame[data-ready=true]").waitFor().catch(async error=>{
        throw new Error("Preview did not decode for message "+id+"; requests: "+JSON.stringify(requests),{cause:error});
      });
    }
    const check=async()=>{
      await page.waitForFunction(()=>{
        const rows=[801,802,803].map(id=>document.querySelector('[data-view-anchor="message:'+id+'"]'));
        if(rows.some(row=>!row)) return false;
        const boxes=rows.map(row=>row.querySelector(".chat-attachment-visual").getBoundingClientRect());
        return boxes.every(r=>Math.abs(r.width/r.height-24/34)<.025 &&
          Math.abs(r.width-boxes[0].width)<2 && Math.abs(r.height-boxes[0].height)<2);
      },null,{timeout:5000}).catch(async error=>{
        const state=await page.locator(".messages > .chat-single-attachment").evaluateAll(rows=>rows.map(row=>{
          const frame=row.querySelector(".chat-media-frame"),tile=row.querySelector(".chat-attachment-visual");
          const rect=tile?.getBoundingClientRect();
          return {id:row.dataset.viewAnchor,decoded:frame?.dataset.decodedLayoutRatio,
            width:rect?.width,height:rect?.height,layout:row.style.getPropertyValue("--card-layout-ratio")};
        }));
        throw new Error("RAW preview geometry differs from PNG: "+JSON.stringify(state),{cause:error});
      });
      const boxes=await page.locator(".messages > .chat-single-attachment").evaluateAll(rows=>rows.map(row=>{
        const tile=row.querySelector(".chat-attachment-visual").getBoundingClientRect();
        return [tile.width,tile.height];
      }));
      assert.equal(boxes.length,3);
      return boxes;
    };
    await check();
    assert.equal(await page.locator(".chat-media-frame[data-decoded-layout-ratio]").count(),2);
    for (const id of [802,803]) {
      assert.ok(requests.some(value=>{
        const url=new URL(value,HOST);
        return url.pathname.endsWith("/"+id+"/media") && url.searchParams.get("document_preview")==="true";
      }),"converted preview requested for "+id);
    }
    await page.setViewportSize({width:844,height:390});
    await check();
    await page.setViewportSize({width:390,height:844});
    await check();
    await page.close();
  } finally {
    await browser?.close();
    await new Promise((resolve,reject)=>server.httpServer.close(error=>error?reject(error):resolve()));
  }
});
