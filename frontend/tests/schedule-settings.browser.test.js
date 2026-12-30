import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { preview } from "vite";

test("only administrators can configure the school-wide lesson change notice", { timeout: 60000 }, async () => {
  const port = 22275;
  const server = await preview({ preview: { host: "127.0.0.1", port, strictPort: true }, logLevel: "error" });
  let browser;
  const policy = { lesson_push_enabled: true, lesson_recipients: "both", lesson_recipient_ids: null, student_change_notice_hours: 5, teacher_change_notice_hours: 5, teacher_move_limit: 5, student_move_limit: 5 };
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
    const settings = async (role, id = 1) => {
      const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
      await page.addInitScript(() => localStorage.setItem("uknowapp-auth", "1"));
      await page.route("**/api/**", async route => {
        const path = new URL(route.request().url()).pathname;
        if (path === "/api/panel/me") {
          return route.fulfill({ json: { id, role, full_name: "Пользователь",
            permissions: ["dialogs.own", "boards.view", "structure.view",
              ...(role === "admin" ? ["school.manage", "users.manage"] : [])] } });
        }
        if (path === "/api/admin/users") return route.fulfill({ json: [
          { id: 11, role: "teacher", full_name: "Виктория" },
          { id: 12, role: "student", full_name: "Анна" },
        ] });
        if (path === "/api/admin/overview") return route.fulfill({ json: { teachers: [], counts: {} } });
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
    const timezone = admin.getByRole("region", { name: "Часовой пояс" });
    const trigger = timezone.getByRole("button", { name: /Часовой пояс/ });
    assert.ok(await trigger.evaluate(el => el.parentElement.matches(".settings-timezone")));
    await trigger.click();
    await timezone.getByRole("searchbox", { name: "Поиск часового пояса" }).waitFor();
    await trigger.click();
    assert.equal(await trigger.getAttribute("aria-expanded"), "false");
    await admin.getByRole("button", { name: "Светлая", exact: true }).click();
    for (const width of [390, 1440]) {
      await admin.setViewportSize({ width, height: 900 });
      assert.ok(await admin.locator(".settings-page").evaluate(page => {
        // Resolve CSS color-mix and relative colors through the canvas color parser.
        const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently:true });
        const luminance = color => {
          ctx.clearRect(0, 0, 1, 1);
          ctx.fillStyle = color;
          ctx.fillRect(0, 0, 1, 1);
          const rgb = [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).map(n => n / 255)
            .map(n => n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4);
          return rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722;
        };
        const bg = node => luminance(getComputedStyle(node).backgroundColor);
        const base = luminance(getComputedStyle(document.documentElement).getPropertyValue("--surface"));
        const zones = [...page.querySelectorAll(".settings-notification-list, .settings-rule-zone, .theme-mixer")];
        const fields = [...page.querySelectorAll(".workspace-timezone-trigger, .settings-rule-zone select")];
        return zones.length >= 4 && zones.every(zone => bg(zone) > base && bg(zone) >= bg(zone.closest(".settings-section"))) &&
          fields.length >= 5 && fields.every(field => (bg(field) + .05) / (luminance(getComputedStyle(field).color) + .05) >= 4.5);
      }), "light theme panels are brighter than the background and controls stay readable");
    }
    await admin.setViewportSize({ width:390, height:800 });
    const second = await settings("admin", 2);
    const recipients = 'select[name="lesson_recipients"]';
    await second.waitForFunction(selector => document.querySelector(selector)?.disabled === false, recipients);
    assert.equal(await second.locator(recipients).inputValue(), "all");
    await Promise.all([
      admin.waitForResponse(r => r.url().endsWith("/api/schedule/settings") && r.request().method() === "PUT" && r.ok()),
      admin.locator(recipients).selectOption("teacher"),
    ]);
    await second.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await second.waitForFunction(selector => document.querySelector(selector)?.value === "teacher", recipients);
    const filter = admin.getByRole("combobox", { name: "Участники: Пуши участникам" });
    await filter.selectOption("selected");
    const directory = admin.getByRole("group", { name: "Выбор участников: Пуши участникам" });
    assert.equal(await directory.getByRole("checkbox", { name: "Анна" }).count(), 1);
    const teacher = directory.getByRole("checkbox", { name: "Виктория" });
    await teacher.waitFor();
    await Promise.all([
      admin.waitForResponse(r => r.url().endsWith("/api/schedule/settings") && r.request().method() === "PUT" &&
        r.request().postDataJSON().lesson_recipient_ids?.includes(11)),
      teacher.check(),
    ]);
    assert.deepEqual(policy.lesson_recipient_ids, [11]);
    await second.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await second.getByRole("checkbox", { name: "Виктория" }).waitFor();
    await second.waitForFunction(() => [...document.querySelectorAll(".settings-rule-recipients input[type=checkbox]")].some(input => input.checked));
    await second.close();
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
    assert.equal(await admin.locator(recipients).inputValue(), "selected");
    assert.ok(await admin.getByRole("checkbox", { name: "Виктория" }).isChecked());
    await Promise.all([
      admin.waitForResponse(r => r.url().endsWith("/api/schedule/settings") && r.request().method() === "PUT" &&
        r.request().postDataJSON().lesson_recipient_ids?.length === 0),
      admin.getByRole("checkbox", { name: "Виктория" }).uncheck(),
    ]);
    assert.deepEqual(policy.lesson_recipient_ids, []);
    assert.ok(!await admin.getByRole("checkbox", { name: "Виктория" }).isChecked());
    const toggle = admin.getByRole("button", { name: "Пуши участникам", exact: true });
    await Promise.all([
      admin.waitForResponse(r => r.url().endsWith("/api/schedule/settings") && r.request().postDataJSON()?.lesson_push_enabled === false),
      toggle.click(),
    ]);
    assert.equal(policy.lesson_push_enabled, false);
    await Promise.all([
      admin.waitForResponse(r => r.url().endsWith("/api/schedule/settings") && r.request().postDataJSON()?.lesson_push_enabled === true),
      toggle.click(),
    ]);
    await filter.selectOption("all");
    await admin.waitForFunction(() => document.querySelector('[aria-label="Участники: Пуши участникам"]')?.value === "all");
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
