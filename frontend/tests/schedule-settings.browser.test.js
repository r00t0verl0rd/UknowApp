import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { preview } from "vite";

test("only administrators can configure the school-wide lesson change notice", { timeout: 60000 }, async () => {
  const port = 22275;
  const server = await preview({ preview: { host: "127.0.0.1", port, strictPort: true }, logLevel: "error" });
  let browser;
  let hours = 5;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
    const settings = async role => {
      const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
      await page.addInitScript(() => localStorage.setItem("uknowapp-auth", "1"));
      await page.route("**/api/**", async route => {
        const path = new URL(route.request().url()).pathname;
        if (path === "/api/panel/me") {
          return route.fulfill({ json: { id: 1, role, full_name: "Пользователь",
            permissions: ["dialogs.own", "boards.view", "structure.view",
              ...(role === "admin" ? ["school.manage", "users.manage"] : [])] } });
        }
        if (path === "/api/view-preferences") return route.fulfill({ json: { values: {} } });
        if (path === "/api/push/preferences") return route.fulfill({ json: { categories: {}, participants: [] } });
        if (path === "/api/schedule/settings") {
          assert.equal(role, "admin");
          if (route.request().method() === "PUT") hours = route.request().postDataJSON().change_notice_hours;
          return route.fulfill({ json: { change_notice_hours: hours } });
        }
        return route.fulfill({ json: [] });
      });
      await page.goto(`http://127.0.0.1:${port}/settings`);
      await page.getByRole("region", { name: "Настройки", exact: true }).waitFor();
      return page;
    };
    const control = page => page.getByRole("combobox", { name: "Лимит отмены и переноса урока" });
    const expectValue = (page, value) => page.waitForFunction(value =>
      document.querySelector('[aria-labelledby="schedule-change-notice-label"]')?.value === value, String(value));
    const admin = await settings("admin");
    await expectValue(admin, 5);
    assert.deepEqual(await control(admin).locator("option").evaluateAll(options => options.map(option => Number(option.value))),
      [...Array.from({ length: 25 }, (_, i) => i), 48, 72]);
    for (const value of [0, 72]) {
      await control(admin).selectOption(String(value));
      await admin.getByRole("status").filter({ hasText: "Настройка сохранена" }).waitFor();
      assert.equal(hours, value);
    }
    await admin.reload();
    await expectValue(admin, 72);
    assert.ok(await admin.getByRole("region", { name: "Настройки", exact: true }).evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await admin.close();
    for (const role of ["teacher", "student"]) {
      const page = await settings(role);
      assert.equal(await control(page).count(), 0);
      await page.close();
    }
  } finally {
    await browser?.close();
    await new Promise(resolve => server.httpServer.close(resolve));
  }
});
