import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { preview } from "vite";

const PORT = 22329;
const origin = "http://127.0.0.1:" + PORT;
const teacher = { id: 7, full_name: "Учитель", role: "teacher" };
const older = { id: 11, status: "active", teacher, student: { id: 8, full_name: "Первый ученик", role: "student" },
  message_count: 12, unread_count: 0, admin_unread_count: 1,
  created_at: "2026-11-20T10:00:00Z", last_message_at: "2026-12-01T10:00:00Z" };
const newer = { ...older, id: 12, student: { id: 9, full_name: "Второй ученик", role: "student" },
  message_count: 8, unread_count: 4, admin_unread_count: 0, last_message_at: "2026-12-02T10:00:00Z" };

test("admin observer inbox sorts by its own counter in two sessions and handles read events", { timeout: 30000 }, async () => {
  const server = await preview({ preview: { host: "127.0.0.1", port: PORT, strictPort: true }, logLevel: "error" });
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
    const pages = [];
    let snapshot = [newer, older];
    for (const width of [390, 1280]) {
      const context = await browser.newContext({ viewport: { width, height: 800 } });
      await context.addInitScript(() => {
        localStorage.setItem("uknowapp-auth", "1");
        window.EventSource = class extends EventTarget {
          constructor() { super(); window.observerStream = this; }
          close() {}
        };
      });
      const page = await context.newPage();
      pages.push(page);
      await page.route("**/api/**", route => {
        const path = new URL(route.request().url()).pathname;
        let json = [];
        if (path === "/api/panel/me") json = { role: "admin", full_name: "Администратор",
          permissions: ["dialogs.observe", "dialogs.own", "structure.view", "users.manage"] };
        else if (path === "/api/panel/conversations") json = snapshot;
        else if (path === "/api/admin/overview") json = { teachers: [] };
        return route.fulfill({ json });
      });
      await page.goto(origin + "/dialogs");
      await page.waitForFunction(() => window.observerStream && document.querySelectorAll(".chat-item").length === 2);
    }
    const assertFirst = async (id, count) => {
      for (const page of pages) {
        await page.waitForFunction(expected => document.querySelector(".chat-item")?.dataset.viewAnchor === "chat:conversation:" + expected, id);
        assert.equal(await page.locator(".chat-item").first().getByLabel(count + " непрочитанных администратором сообщений").count(), count ? 1 : 0);
      }
    };
    const publish = async (event_id, summary, actor_role, action = "read") => {
      snapshot = snapshot.map(row => row.id === summary.id ? { ...row, ...summary } : row);
      for (const page of pages) await page.evaluate(payload => window.observerStream.dispatchEvent(
        new MessageEvent("update", { data: JSON.stringify(payload) })), {
        event_id, conversation_id: summary.id, conversation_type: "conversation", action,
        actor_role, summary, message_ids: [101], read_at: "2026-12-03T10:00:00Z",
      });
    };
    await assertFirst(11, 1);
    await publish(1, { ...older, unread_count: 0 }, "student");
    await assertFirst(11, 1);
    await publish(2, { ...older, admin_unread_count: 0 }, "admin");
    await assertFirst(12, 0);
    await publish(3, { ...older, admin_unread_count: 1, message_count: 13 }, "teacher", "upsert");
    await assertFirst(11, 1);
    for (const page of pages) {
      assert.equal(await page.locator(".chat-item").first().getByLabel("13 сообщений всего").count(), 1);
      await page.context().close();
    }
  } finally {
    await browser?.close();
    await new Promise((resolve, reject) => server.httpServer.close(error => error ? reject(error) : resolve()));
  }
});
