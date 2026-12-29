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
        if (["/api/admin/users/11", "/api/admin/users/12"].includes(url.pathname) && route.request().method() === "DELETE") {
          assert.equal(url.searchParams.get("permanent"), "true");
          assert.equal(url.searchParams.get("purge_history"), "true");
          const id = Number(url.pathname.split("/").at(-1));
          changes.push(`delete:${id}`); people.splice(people.findIndex(person => person.id === id), 1);
          return route.fulfill({ json: { ok: true, deleted_user_id: id } });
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
      for (const [label, descriptionId, description] of [
        ["В архив", "participant-archive-description", "История сохранится. Можно восстановить участника."],
        ["Удалить полностью", "participant-purge-description", "Профиль, уроки и чаты удалятся навсегда."],
      ]) {
        const card = dialog.getByRole("button", { name: label, exact: true });
        assert.equal(await card.getAttribute("aria-describedby"), descriptionId);
        assert.equal(await card.locator("#" + descriptionId).textContent(), description);
        const fits = await card.evaluate(button => {
          const bounds = button.getBoundingClientRect();
          const title = button.querySelector(".participant-action-title");
          const hint = button.querySelector(".hint");
          const range = document.createRange();
          range.selectNodeContents(title);
          const titleBounds = range.getBoundingClientRect();
          const hintBounds = hint.getBoundingClientRect();
          return range.getClientRects().length === 1 &&
            titleBounds.right <= bounds.right + 1 &&
            hintBounds.right <= bounds.right + 1 &&
            hintBounds.bottom <= bounds.bottom + 1 &&
            hintBounds.top >= titleBounds.bottom - 1 &&
            button.scrollWidth <= button.clientWidth + 1;
        });
        assert.ok(fits, `${width}px: ${label} title and explanation remain inside their action card`);
      }
      await dialog.getByRole("button", { name: "Удалить полностью", exact: true }).click();
      await page.getByRole("alertdialog").getByRole("heading", { name: "Удалить полностью?" }).waitFor();
      await page.getByRole("alertdialog").getByRole("button", { name: "Назад" }).click();
      assert.deepEqual(changes, []);
      await dialog.getByRole("button", { name: "В архив" }).click();
      await page.getByRole("alertdialog").waitFor({ state: "hidden" });
      await page.getByText("History user", { exact: true }).waitFor({ state: "hidden" });
      await page.getByRole("button", { name: "Архив", exact: true }).click();
      await page.getByRole("button", { name: "Восстановить History user" }).click();
      await page.getByText("CODE-TEST", { exact: true }).waitFor();
      await page.getByRole("dialog").getByRole("button", { name: "Закрыть" }).click();
      await page.getByRole("button", { name: "Активные", exact: true }).click();
      await page.getByRole("button", { name: "Архивировать или удалить Empty user" }).click();
      dialog = page.getByRole("alertdialog");
      await dialog.getByRole("button", { name: "Удалить полностью", exact: true }).click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Удалить", exact: true }).click();
      await page.getByRole("alertdialog").waitFor({ state: "hidden" });
      await page.getByText("Empty user", { exact: true }).waitFor({ state: "hidden" });
      await page.getByRole("button", { name: "Архивировать или удалить History user" }).click();
      await page.getByRole("alertdialog").getByRole("button", { name: "В архив" }).click();
      await page.getByRole("button", { name: "Архив", exact: true }).click();
      await page.getByRole("button", { name: "Удалить полностью History user" }).click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Удалить полностью", exact: true }).click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Удалить", exact: true }).click();
      await page.getByRole("alertdialog").waitFor({ state: "hidden" });
      await page.getByText("History user", { exact: true }).waitFor({ state: "hidden" });
      assert.deepEqual(changes, ["archive", "restore", "delete:12", "archive", "delete:11"]);
      await page.close();
    }
  } finally {
    await browser?.close();
    await new Promise(resolve => server.httpServer.close(resolve));
  }
});
