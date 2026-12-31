import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { preview } from "vite";

const instant = new Date("2026-01-12T10:00:00Z");
const slot = {
  id: "open-test-slot", teacher_id: 11, status: "open", revision: 1, can_change: true,
  starts_at: "2026-01-13T12:00:00Z", ends_at: "2026-01-13T12:50:00Z",
};

async function appearance(locator) {
  return locator.evaluate(element => {
    const s = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return {
      background: s.backgroundColor, shadow: s.boxShadow, blur: s.backdropFilter,
      radius: s.borderRadius, border: s.borderTopWidth,
      borderStyle: s.borderTopStyle,
      fits: rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 &&
        rect.bottom <= innerHeight && element.scrollWidth <= element.clientWidth + 1,
    };
  });
}

test("floating forms share the capsule popover surface in both themes and across roles", { timeout: 90000 }, async () => {
  const server = await preview({
    preview: { host: "127.0.0.1", port: 22364, strictPort: true }, logLevel: "error",
  });
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
    for (const [theme, width] of [["light", 390], ["dark-soft", 768], ["light", 1366], ["dark-soft", 320]]) {
      for (const role of ["teacher", "student", "admin"]) {
        const page = await browser.newPage({
          viewport: { width, height: 900 }, timezoneId: "UTC", reducedMotion: "reduce",
          hasTouch: width < 1024, isMobile: width < 600,
        });
        try {
          await page.clock.setFixedTime(instant);
          await page.addInitScript(theme => {
            localStorage.setItem("uknowapp-auth", "1");
            localStorage.setItem("uknowapp-theme-v2", theme);
          }, theme);
          await page.route("**/api/**", route => {
            const path = new URL(route.request().url()).pathname;
            const data = {
              "/api/panel/me": {
                id: role === "teacher" ? 11 : role === "student" ? 12 : 1, role, full_name: "Тестовый пользователь",
                permissions: ["dialogs.own", "boards.view", ...(role === "admin" ? ["users.manage", "school.manage", "structure.view"] : [])],
              },
              "/api/admin/users": [{ id: 12, role: "student", full_name: "Ученик" }, { id: 11, role: "teacher", full_name: "Учитель" }],
              "/api/admin/overview": { teachers: [], counts: {} },
              "/api/view-preferences": { values: {} },
              "/api/push/preferences": { categories: {}, participants: [] },
              "/api/schedule": {
                slots: [slot], queue: [],
                open_slots: [{ ...slot, id: "today", starts_at: "2026-01-12T13:00:00Z", ends_at: "2026-01-12T13:50:00Z" }, slot],
                assigned_students: [{ id: 12, full_name: "Ученик" }],
                counters: { purchased: 5, active: 0, available: 5, past: 0 },
                counter_details: { queue: [{ id: 12, name: "Ученик", count: 5 }] },
              },
            };
            return route.fulfill({ json: data[path] ?? [] });
          });
          await page.goto("http://127.0.0.1:22364/" + (role === "admin" ? "users" :
            "schedule?lessonAt=" + encodeURIComponent(slot.starts_at)));
          await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
          let reference, referenceBorder;
          if (role === "teacher") {
            const trigger = page.locator('[data-counter="queue"] .schedule-counter-trigger');
            await trigger.click();
            const popover = page.locator(".schedule-counter-popover:popover-open");
            await popover.waitFor();
            reference = await appearance(popover);
            referenceBorder = await popover.evaluate(el => getComputedStyle(el).borderTopColor);
            await page.keyboard.press("Escape");
            await popover.waitFor({ state: "hidden" });
            await page.getByRole("button", { name: "Свободные слоты: подробности" }).click();
            const times = page.locator(".schedule-open-slots-popover:popover-open");
            await times.waitFor();
            assert.deepEqual(await appearance(times), reference);
            const today = times.locator('h3[aria-current="date"]');
            assert.equal(await today.textContent(), "Пн 12");
            assert.equal(await today.evaluate(el => getComputedStyle(el).borderColor),
              await times.locator("h3").last().evaluate(el => getComputedStyle(el).borderColor),
              "Today has the same quiet outline as the other weekdays in the popup");
            assert.equal(await page.locator(".schedule-calendar-day.is-today > span").evaluate(el =>
              getComputedStyle(el).borderColor), "rgb(255, 149, 0)", "Keep the calendar's current-day marker");
            await page.keyboard.press("Escape");
            await times.waitFor({ state: "hidden" });
            await page.locator(".schedule-calendar-filter").click();
            const menu = page.locator(".schedule-student-menu:popover-open");
            await menu.waitFor();
            assert.deepEqual(await appearance(menu), reference);
            await page.keyboard.press("Escape");
            await menu.waitFor({ state: "hidden" });
          }
          if (role === "admin") {
            await page.getByRole("button", { name: "Изменить профиль Ученик" }).click();
          } else {
            const openSlot = page.getByRole("button", { name: /Свободное,.*12:00/ });
            assert.equal(await openSlot.getAttribute("title"), null, "A native tooltip must not cover the free times");
            if (role === "student" && width < 600) await openSlot.tap();
            else await openSlot.click();
          }
          const dialog = page.locator("dialog.native-dialog[open]");
          await dialog.waitFor();
          const style = await appearance(dialog);
          assert.equal(style.blur, "blur(12px)", role + " has the capsule blur");
          assert.equal(style.radius, "16px");
          assert.equal(style.border, "1px");
          assert.equal(style.borderStyle, "solid");
          assert.ok(style.fits, role + " fits " + width + "px");
          if (reference) {
            assert.deepEqual(style, reference, "form and pill use the same frosted surface");
            assert.equal(await dialog.evaluate(el => getComputedStyle(el).borderTopColor), referenceBorder,
              "the neutral dialog uses the vivid queue pill outline");
          }
          // Form autofocus must not select a field or show a premature focus ring.
          assert.ok(await dialog.evaluate(el => el.contains(document.activeElement)));
          if (role === "teacher") {
            assert.equal(await dialog.getByRole("button", { name: "Записать ученика" }).isDisabled(), true);
            const search = dialog.getByRole("searchbox", { name: "Поиск ученика по имени" });
            await search.fill("УЧЕ");
            const result = dialog.getByRole("button", { name: /^Ученик/ });
            if (width < 1024) await result.tap();
            else await result.click();
            assert.equal(await dialog.getByRole("button", { name: "Записать ученика" }).isEnabled(), true);
            assert.equal(await dialog.getByRole("button", { name: "Назад", exact: true }).count(), 0);
            assert.equal(await dialog.locator(".modal-actions > .btn").count(), 1);
            assert.equal(await dialog.locator(".schedule-slot-selection").textContent(), "Ученик");
            assert.equal(await dialog.getByRole("button", { name: "Закрыть слот" }).count(), 0);
            await result.click();
            assert.ok(await dialog.getByRole("button", { name: "Закрыть слот" }).isEnabled());
            assert.ok(await dialog.getByRole("button", { name: "Записать ученика" }).isDisabled());
            const close = dialog.locator(".modal-head").getByRole("button", { name: "Закрыть", exact: true });
            // The common header icon sits to the right of the title; it dismisses without booking.
            assert.ok(await dialog.locator(".modal-head").evaluate(head =>
              head.querySelector(".ui-icon-button").getBoundingClientRect().left >= head.querySelector("h2").getBoundingClientRect().right));
            await close.click();
            await dialog.waitFor({ state: "hidden" });
            await page.getByRole("button", { name: /Свободное,.*12:00/ }).click();
            await dialog.waitFor();
            assert.equal(await dialog.getByRole("searchbox", { name: "Поиск ученика по имени" }).inputValue(), "");
            assert.equal(await dialog.getByRole("button", { name: "Записать ученика" }).isDisabled(), true);
          }
          await page.keyboard.press("Escape");
          await dialog.waitFor({ state: "hidden" });
          if (role === "teacher" && width < 600) {
            await page.getByRole("button", { name: /Свободное,.*12:00/ }).tap();
            await dialog.waitFor();
            assert.deepEqual(await appearance(dialog), reference);
            assert.equal(await page.getByRole("alertdialog").count(), 0);
            assert.ok(await dialog.getByRole("button", { name: "Закрыть слот" }).isEnabled());
            await dialog.getByRole("searchbox", { name: "Поиск ученика по имени" }).fill("уч");
            await dialog.getByRole("button", { name: /^Ученик/ }).tap();
            assert.ok(await dialog.getByRole("button", { name: "Записать ученика" }).isEnabled());
            await page.keyboard.press("Escape");
            await dialog.waitFor({ state: "hidden" });
          }
        } finally {
          await page.close();
        }
      }
    }
  } finally {
    await browser?.close();
    await new Promise(resolve => server.httpServer.close(resolve));
  }
});
