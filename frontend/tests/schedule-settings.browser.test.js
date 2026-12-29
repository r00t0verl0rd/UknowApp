import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { preview } from "vite";

test("only administrators can configure the school-wide lesson change notice", { timeout: 60000 }, async () => {
  const port = 22275;
  const server = await preview({ preview: { host: "127.0.0.1", port, strictPort: true }, logLevel: "error" });
  let browser;
  const policy = { student_change_notice_hours: 5, teacher_change_notice_hours: 5, teacher_move_limit: 5, student_move_limit: 5 };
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
          if (route.request().method() === "PUT") {
            Object.assign(policy, route.request().postDataJSON());
          }
          return route.fulfill({ json: policy });
        }
        return route.fulfill({ json: [] });
      });
      await page.goto(`http://127.0.0.1:${port}/settings`);
      await page.locator(".settings-page").waitFor();
      return page;
    };
    const control = page => page.locator(".settings-rule-time select");
    const admin = await settings("admin");
    const updates = { student_change_notice_hours: 72, teacher_change_notice_hours: 12,
      teacher_move_limit: 90, student_move_limit: 0 };
    for (const [field, value] of Object.entries(updates)) {
      const limit = admin.locator(`select[name="${field}"]`);
      await admin.waitForFunction(field => document.querySelector(`select[name="${field}"]`)?.disabled === false, field);
      assert.equal(await limit.inputValue(), "5");
      assert.deepEqual(await limit.locator("option").evaluateAll(options => options.map(o => Number(o.value))),
        field.endsWith("hours") ? [1, 2, 3, 4, 5, 6, 12, 24, 48, 72] : [1, 2, 3, 4, 5, 10, 15, 20, 30, 60, 90, 0]);
      const saved = admin.waitForResponse(r => r.url().endsWith("/api/schedule/settings") && r.request().method() === "PUT" && r.ok());
      await limit.selectOption(String(value));
      await saved;
      assert.equal(policy[field], value);
    }
    await admin.reload();
    await admin.waitForFunction(() => document.querySelector('[name="student_change_notice_hours"]')?.value === "72");
    assert.equal(await admin.locator('[name="teacher_change_notice_hours"]').inputValue(), "12");
    assert.equal(await admin.locator('[name="teacher_move_limit"]').inputValue(), "90");
    assert.equal(await admin.locator('[name="student_move_limit"]').inputValue(), "0");
    assert.ok(await admin.locator(".settings-page").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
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
