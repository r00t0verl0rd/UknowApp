import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { preview } from "vite";

test("participant archive and permanent deletion are distinct actions on desktop and mobile", { timeout: 60000 }, async () => {
  const server = await preview({ preview: { host: "127.0.0.1", port: 22249, strictPort: true }, logLevel: "error" });
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
    for (const width of [1280, 390, 320]) {
      const page = await browser.newPage({ viewport: { width, height: 760 }, isMobile: width < 500, hasTouch: width < 500 });
      const people = [
        { id: 11, role: "student", full_name: "History user", can_delete: false },
        { id: 12, role: "student", full_name: "Empty user", can_delete: true },
      ];
      const changes = [];
      await page.addInitScript(() => localStorage.setItem("uknowapp-auth", "1"));
      await page.route("**/api/**", async route => {
        const url = new URL(route.request().url());
        if (url.pathname === "/api/panel/events") return route.fulfill({ status: 204 });
        if (url.pathname === "/api/panel/me") return route.fulfill({ json: {
          id: 1, role: "admin", full_name: "Администратор",
          permissions: ["structure.view", "users.manage", "dialogs.own", "school.manage", "dialogs.observe"],
        } });
        if (url.pathname === "/api/admin/users") return route.fulfill({
          json: people.filter(p => Boolean(p.archived_at) === (url.searchParams.get("archived") === "true")),
        });
        if (url.pathname === "/api/admin/users/11/archive") {
          people[0].archived_at = "2026-12-29T00:00:00Z";
          changes.push("archive"); return route.fulfill({ json: { ok: true, archived_user_id: 11 } });
        }
        if (url.pathname === "/api/admin/users/11/restore") {
          delete people[0].archived_at;
          changes.push("restore"); return route.fulfill({ json: { ...people[0], web_username: "history", issued_access_code: "CODE-TEST" } });
        }
        if (url.pathname === "/api/admin/users/12" && route.request().method() === "DELETE") {
          assert.equal(url.searchParams.get("permanent"), "true");
          changes.push("delete"); people.splice(1, 1); return route.fulfill({ json: { ok: true, deleted_user_id: 12 } });
        }
        if (url.pathname === "/api/admin/overview") return route.fulfill({ json: { counts: {}, teachers: [] } });
        return route.fulfill({ json: [] });
      });
      await page.goto("http://127.0.0.1:22249/users");
      await page.getByRole("button", { name: "Изменить профиль History user" }).click();
      const heading = page.getByRole("heading", { name: "Редактировать профиль участника" });
      await heading.waitFor();
      const fits = await heading.evaluate(el => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return range.getBoundingClientRect().right <= el.getBoundingClientRect().right + 1
          && range.getClientRects().length === 1;
      });
      assert.equal(fits, true, "profile heading fits on one line");
      await page.getByRole("button", { name: "Закрыть окно" }).click();
      await page.getByRole("button", { name: "Архивировать или удалить History user" }).click();
      let dialog = page.getByRole("alertdialog");
      await dialog.getByText("Безвозвратное удаление недоступно", { exact: false }).waitFor();
      assert.equal(await dialog.getByRole("button", { name: "Удалить безвозвратно" }).count(), 0);
      await dialog.getByRole("button", { name: "В архив" }).click();
      await page.getByText("History user", { exact: true }).waitFor({ state: "hidden" });
      await page.getByRole("button", { name: "Архив", exact: true }).click();
      await page.getByRole("button", { name: "Восстановить History user" }).click();
      await page.getByText("CODE-TEST", { exact: true }).waitFor();
      await page.getByRole("dialog").getByRole("button", { name: "Закрыть" }).click();
      await page.getByRole("button", { name: "Активные", exact: true }).click();
      await page.getByRole("button", { name: "Архивировать или удалить Empty user" }).click();
      dialog = page.getByRole("alertdialog");
      await dialog.getByRole("button", { name: "Удалить безвозвратно" }).click();
      await page.getByText("Empty user", { exact: true }).waitFor({ state: "hidden" });
      assert.deepEqual(changes, ["archive", "restore", "delete"]);
      await page.close();
    }
  } finally {
    await browser?.close();
    await new Promise(resolve => server.httpServer.close(resolve));
  }
});
