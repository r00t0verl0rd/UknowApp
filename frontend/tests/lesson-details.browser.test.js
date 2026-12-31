import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { preview } from "vite";

test("student views completed lessons and adjusts the mixer", { timeout: 45000 }, async () => {
  const server = await preview({ preview: { host: "127.0.0.1", port: 22362, strictPort: true }, logLevel: "error" });
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
    const page = await browser.newPage({ timezoneId: "UTC", viewport: { width: 320, height: 800 } });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(() => localStorage.setItem("uknowapp-auth", "1"));
    const start = new Date();
    start.setUTCDate(start.getUTCDate() - 1);
    start.setUTCHours(12, 0, 0, 0);
    const slots = [45, 50].map((minutes, id) => ({
      id: id + 1, status: id ? "booked" : "past", can_change: false,
      starts_at: new Date(+start + id * 3600000).toISOString(),
      ends_at: new Date(+start + id * 3600000 + minutes * 60000).toISOString(),
    }));
    await page.context().route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      const data = {
        "/api/panel/me": { id: 12, role: "student", full_name: "Ученик", permissions: ["dialogs.own"] },
        "/api/view-preferences": { values: {} },
        "/api/push/preferences": { categories: {}, participants: [] },
        "/api/schedule": { slots, counters: { purchased: 2, active: 0, available: 0, past: 2 } },
      };
      return route.fulfill({ json: data[path] ?? [] });
    });
    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto("http://127.0.0.1:22362/schedule?lessonAt=" + encodeURIComponent(slots[0].starts_at));
      const lessons = page.locator(".schedule-free-time-block.is-past");
      const popup = page.locator(".schedule-lesson-popover:popover-open");
      await lessons.first().click();
      await popup.waitFor();
      assert.deepEqual(await popup.locator("td").allTextContents(), [start.toLocaleDateString("ru-RU", {timeZone:"UTC"}), "12:00 – 12:45", "45 мин"]);
      assert.ok(await popup.evaluate(el => el.getBoundingClientRect().left >= 0 &&
        el.getBoundingClientRect().right <= innerWidth && el.scrollWidth <= el.clientWidth));
      await lessons.first().click();
      await popup.waitFor({ state: "hidden" });
      await lessons.last().press("Enter");
      await popup.getByText("50 мин").waitFor();
      await lessons.first().press("Enter");
      await popup.getByText("45 мин").waitFor();
      await page.keyboard.press("Escape");
      await popup.waitFor({ state: "hidden" });
      assert.equal(await page.getByRole("alertdialog").count(), 0);
      await lessons.first().click();
      await popup.waitFor();
      await page.locator(".schedule-calendar-range").click();
      await popup.waitFor({ state: "hidden" });
      await page.goto("http://127.0.0.1:22362/settings");
      const hue = page.getByRole("slider", {name:"Сдвиг"});
      const variation = page.getByRole("slider", {name:"Разброс"});
      await hue.press("Home");
      await variation.press("End");
      assert.equal(await hue.getAttribute("aria-valuenow"), "-180");
      assert.equal(await variation.getAttribute("aria-valuenow"), "100");
      assert.equal(await page.locator(".theme-mixer-readout g").count(), 7);
      await page.getByRole("button", {name:"Сбросить цвета"}).click();
      assert.equal(await page.locator(".theme-mixer-readout g").count(), 2);
      assert.ok(await page.locator(".settings-page").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await new Promise(resolve => server.httpServer.close(resolve));
  }
});
