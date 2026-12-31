import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { preview } from "vite";

test("admin opens a lesson date and saves a participant push filter", { timeout: 60000 }, async () => {
  const port = 22286;
  const server = await preview({ preview: { host: "127.0.0.1", port, strictPort: true }, logLevel: "error" });
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, timezoneId: "UTC" });
    await page.addInitScript(() => {
      localStorage.setItem("uknowapp-auth", "1");
      if (!localStorage.getItem("test-push-initialized")) {
        localStorage.setItem("uknowapp-push-disabled", "1");
        localStorage.setItem("test-push-initialized", "1");
      }
      Object.defineProperty(Notification, "permission", { get: () => "granted" });
      let subscription = null;
      const registration = { active: true, pushManager: {
        getSubscription: async () => subscription,
        subscribe: async () => {
          subscription = {
            endpoint: "https://push.example.test/device",
            toJSON: () => ({ endpoint: "https://push.example.test/device", keys: { p256dh: "test", auth: "test" } }),
            unsubscribe: async () => { subscription = null; return true; },
          };
          return subscription;
        },
      } };
      Object.defineProperty(navigator.serviceWorker, "getRegistration", { value: async () => registration });
    });
    const participants = [{ id: 12, role: "student", full_name: "Анна" }, { id: 11, role: "teacher", full_name: "Виктория" }];
    const categories = { chat: { enabled: true }, booking: { enabled: false, participant_ids: null },
      change: { enabled: false, participant_ids: null } };
    const policy = { lesson_recipients: "both", lesson_recipient_ids: null, lesson_push_enabled: true };
    const queries = [];
    await page.route("**/api/**", async route => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (path === "/api/panel/me") return route.fulfill({ json: { id: 1, role: "admin", full_name: "Администратор",
        permissions: ["dialogs.own", "boards.view", "structure.view", "school.manage", "users.manage"] } });
      if (path === "/api/view-preferences") return route.fulfill({ json: { values: {} } });
      if (path === "/api/admin/users") return route.fulfill({ json: participants });
      if (path === "/api/admin/overview") return route.fulfill({ json: { teachers: [], counts: {} } });
      if (path === "/api/schedule") {
        queries.push(url.searchParams.get("participant_id"));
        return route.fulfill({ json: { counters: { purchased: 5, active: 0, available: 5, past: 0 }, slots: [] } });
      }
      if (path === "/api/push/public-key") return route.fulfill({ json: { enabled: true, public_key: "AQ" } });
      if (path === "/api/push/subscribe") return route.fulfill({ json: { ok: true } });
      if (path === "/api/push/preferences") return route.fulfill({ json: { categories, participants } });
      if (path === "/api/schedule/settings") {
        if (route.request().method() === "PUT") Object.assign(policy, route.request().postDataJSON());
        return route.fulfill({ json: policy });
      }
      if (path.startsWith("/api/push/preferences/")) {
        const name = path.split("/").at(-1);
        if (name === "lessons") {
          categories.booking = categories.change = route.request().postDataJSON();
          return route.fulfill({ json: { booking: categories.booking, change: categories.change } });
        }
        categories[name] = route.request().postDataJSON();
        return route.fulfill({ json: categories[name] });
      }
      return route.fulfill({ json: [] });
    });
    const date = new Date(Date.now() + 21 * 86400000);
    date.setUTCHours(15, 0, 0, 0);
    const day = date.toISOString().slice(0, 10);
    await page.goto(`http://127.0.0.1:${port}/schedule?lessonAt=${encodeURIComponent(date.toISOString())}&participant=12`);
    await page.waitForFunction(({ day }) => {
      const target = document.querySelector(`[data-calendar-date="${day}"]`);
      const scroll = document.querySelector(".schedule-calendar-scroll");
      if (!target || !scroll) return false;
      const rect = target.getBoundingClientRect();
      const bounds = scroll.getBoundingClientRect();
      return rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1 &&
        !new URLSearchParams(location.search).has("lessonAt");
    }, { day });
    assert.ok(queries.length > 0 && queries.every(id => id === "12"));
    await page.getByRole("button", { name: "Настройки", exact: true }).click();
    await page.waitForURL("**/settings");
    await page.locator(".settings-page").waitFor();
    assert.equal(await page.getByRole("dialog", { name: "Настройки" }).count(), 0);
    assert.equal(await page.locator(".desktop-sidebar-settings").getAttribute("aria-current"), "page");
    assert.equal(await page.getByRole("region", { name: "Уведомления", exact: true }).count(), 1);
    assert.equal(await page.getByRole("region", { name: "Микшер темы", exact: true }).count(), 1);
    assert.equal(await page.getByRole("region", { name: "Часовой пояс", exact: true }).count(), 1);
    const change = page.getByRole("button", { name: "Запись, перенос и отмена уроков" });
    const master = page.locator(".settings-notifications > .settings-section-heading > .push-toggle");
    await page.locator(".settings-incoming").waitFor({ state: "attached" });
    assert.equal(await master.getAttribute("aria-pressed"), "false");
    assert.equal(await page.locator(".settings-notifications .settings-device").count(), 0);
    assert.equal(await page.getByText("На этом устройстве", { exact: true }).count(), 0);
    assert.equal(await page.getByText("Пуши выключены", { exact: true }).count(), 0);
    assert.equal(await page.getByText("Какие пуши получать", { exact: true }).count(), 0);
    assert.equal(await page.getByText(/Категории действуют на всех ваших устройствах/).count(), 0);
    const incoming = page.getByRole("group", { name: "Входящие уведомления" });
    const checkCollapsed = async () => {
      const panel = page.locator(".settings-notifications > .ui-disclosure-panel");
      await page.waitForFunction(() => {
        const panel = document.querySelector(".settings-notifications > .ui-disclosure-panel");
        return panel?.inert && panel.getBoundingClientRect().height === 0 && getComputedStyle(panel).opacity === "0";
      });
      assert.equal(await panel.getAttribute("data-open"), "false");
      assert.ok(await incoming.evaluate(el => el.closest(".ui-disclosure-panel").inert));
    };
    await checkCollapsed();
    const outgoing = page.getByRole("region", { name: "Расписание школы" }).getByRole("combobox", { name: "Участники: Пуши участникам", exact: true });
    assert.equal(await outgoing.inputValue(), "all");
    await outgoing.click();
    assert.equal(await page.locator("dialog[open]").count(), 0);
    assert.ok(await outgoing.evaluate(el => {
      const field = el.getBoundingClientRect(), row = el.options[0].getBoundingClientRect();
      return el.matches(":open") && Math.abs(row.left - field.left) < 10 &&
        (Math.abs(row.top - field.bottom) < 16 || Math.abs(el.options[el.options.length - 1].getBoundingClientRect().bottom - field.top) < 16);
    }));
    assert.deepEqual(await outgoing.locator("option").evaluateAll(items => items.map(o => o.value)), ["all", "student", "teacher", "selected"]);
    await page.keyboard.press("Escape");
    assert.ok(await outgoing.evaluate(el => document.activeElement === el));
    await outgoing.click();
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/api/schedule/settings") && response.request().method() === "PUT"),
      outgoing.locator('option[value="student"]').click(),
    ]);
    assert.equal(policy.lesson_recipients, "student");
    await master.click();
    await change.waitFor();
    const chats = incoming.getByRole("group", { name: "Чаты", exact: true });
    const lessons = incoming.getByRole("group", { name: "Уроки" });
    assert.equal(await chats.getByRole("button", { name: "Сообщения в чатах" }).count(), 1);
    assert.equal(await lessons.getByRole("button").count(), 1);
    assert.equal(await incoming.locator('[name="lesson_recipients"]').count(), 0);
    assert.equal(await change.getAttribute("aria-pressed"), "false");
    await change.click();
    await page.waitForFunction(() => document.querySelector('[aria-label="Запись, перенос и отмена уроков"]')?.getAttribute("aria-pressed") === "true");
    const selection = page.getByRole("combobox", { name: "Участники: Запись, перенос и отмена уроков" });
    const badge = selection.locator("..").locator(":scope > .ui-count-badge");
    await selection.click();
    assert.equal(await page.locator("dialog[open]").count(), 0);
    await page.keyboard.press("Escape");
    assert.ok(await selection.evaluate(el => document.activeElement === el));
    await selection.click();
    await selection.locator('option[value="selected"]').click();
    const directory = page.getByRole("group", { name: "Выбор участников: Запись, перенос и отмена уроков" });
    await directory.waitFor();
    const students = directory.getByRole("group", { name: "Ученики", exact: true });
    const teachers = directory.getByRole("group", { name: "Преподаватели", exact: true });
    const anna = students.getByRole("checkbox", { name: "Анна", exact: true });
    const victoria = teachers.getByRole("checkbox", { name: "Виктория", exact: true });
    assert.equal(await lessons.getAttribute("data-role"), "admin");
    assert.equal(await students.getAttribute("data-role"), "student");
    assert.equal(await teachers.getAttribute("data-role"), "teacher");
    assert.equal(await badge.textContent(), "0");
    await badge.evaluate(element => document.fonts.ready.then(() => undefined));
    const offset = await badge.evaluate(element => {
      const outer = element.getBoundingClientRect();
      const value = element.querySelector(".ui-count-value").getBoundingClientRect();
      return [value.left + value.width / 2 - outer.left - outer.width / 2,
        value.top + value.height / 2 - outer.top - outer.height / 2];
    });
    assert.ok(offset.every(delta => Math.abs(delta) < 0.6), "Count stays centered on both axes");
    assert.equal(await incoming.getByText(/Нет участников — нет пушей|Пуши об уроках с любым|Действия участников и других админов|Общие и личные чаты/).count(), 0);
    const search = page.getByRole("searchbox", { name: "Поиск: Запись, перенос и отмена уроков" });
    await search.fill("викт");
    assert.equal(await students.count(), 0);
    assert.ok(await victoria.isVisible());
    await search.fill("");
    await anna.waitFor();
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/api/push/preferences/lessons") &&
        response.request().postDataJSON().participant_ids?.includes(12)),
      anna.press("Space"),
    ]);
    await page.waitForFunction(() => {
      const filter = document.querySelector('[aria-label="Участники: Запись, перенос и отмена уроков"]');
      return !filter?.disabled && filter?.parentElement.querySelector(":scope > .ui-count-badge")?.textContent === "1";
    });
    assert.deepEqual(categories.change, { enabled: true, participant_ids: [12], audience: "all" });
    assert.equal(await badge.textContent(), "1");
    assert.ok(!(await selection.innerText()).includes("(1)"));
    assert.ok(await anna.isChecked());
    assert.equal(await directory.getByRole("checkbox", { name: /Выбрать всех/ }).count(), 2);
    await Promise.all([
      page.waitForResponse(r => r.url().endsWith("/api/push/preferences/lessons") &&
        r.request().postDataJSON().participant_ids?.length === 2),
      teachers.getByRole("checkbox", { name: "Выбрать всех: Преподаватели" }).check(),
    ]);
    assert.ok(await anna.isChecked() && await victoria.isChecked());
    await search.fill("викт");
    await Promise.all([
      page.waitForResponse(r => r.url().endsWith("/api/push/preferences/lessons") &&
        r.request().postDataJSON().participant_ids?.length === 1),
      teachers.getByRole("checkbox", { name: "Выбрать всех: Преподаватели" }).uncheck(),
    ]);
    await search.fill("");
    assert.ok(await anna.isChecked() && !await victoria.isChecked());
    assert.equal(await directory.getByRole("checkbox", { name: /Выбрать всех/ }).count(), 2);
    for (const [theme, width] of [["Светлая", 390], ["Тёмная", 768], ["Тёмная", 1280]]) {
      await page.getByRole("button", { name: theme, exact: true }).click();
      await page.setViewportSize({ width, height: 900 });
      const studentColor = await anna.evaluate(el => getComputedStyle(el).accentColor);
      const teacherColor = await victoria.evaluate(el => getComputedStyle(el).accentColor);
      assert.notEqual(studentColor, teacherColor);
      assert.notEqual(studentColor, "auto");
      assert.ok(await anna.evaluate(el => getComputedStyle(el, "::after").content !== "none"));
      assert.ok(await victoria.evaluate(el => {
        const style = getComputedStyle(el);
        const canvas = document.createElement("canvas").getContext("2d");
        canvas.fillStyle = style.backgroundColor;
        canvas.fillRect(0, 0, 1, 1);
        const [r, g, b] = canvas.getImageData(0, 0, 1, 1).data;
        return style.appearance === "none" && Math.min(r, g, b) > 160 &&
          getComputedStyle(el, "::after").content === "none";
      }));
      assert.ok(await incoming.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      assert.ok(await anna.isChecked(), "viewport changes must preserve selected participants");
    }
    assert.deepEqual(categories.booking, categories.change);
    assert.equal(await page.getByRole("button", { name: "Напоминания об уроках" }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "Изменение баланса занятий" }).count(), 0);
    await master.click();
    await page.waitForFunction(() => document.querySelector(".settings-notifications > .settings-section-heading > .push-toggle")?.getAttribute("aria-pressed") === "false");
    await checkCollapsed();
    const closedFilter = page.locator('[aria-label="Участники: Запись, перенос и отмена уроков"]');
    assert.ok(await closedFilter.isDisabled());
    assert.ok(await closedFilter.evaluate(el => el.closest(".ui-disclosure-panel").inert));
    assert.deepEqual(categories.change, { enabled: true, participant_ids: [12], audience: "all" });
    await master.click();
    await page.waitForFunction(() => {
      const button = document.querySelector('[aria-label="Запись, перенос и отмена уроков"]');
      return button?.getAttribute("aria-pressed") === "true" && !button.disabled;
    });
    await selection.waitFor();
    assert.equal(await change.getAttribute("aria-pressed"), "true");
    assert.ok(await anna.isChecked());
    await page.reload();
    await page.locator(".settings-page").waitFor();
    await page.waitForFunction(() => {
      const button = document.querySelector('[aria-label="Запись, перенос и отмена уроков"]');
      return button?.getAttribute("aria-pressed") === "true" && !button.disabled;
    });
    assert.equal(await page.getByRole("button", { name: "Запись, перенос и отмена уроков" }).getAttribute("aria-pressed"), "true");
    assert.equal(await outgoing.inputValue(), "student");
    await page.goBack();
    await page.waitForURL("**/schedule");
  } finally {
    await browser?.close();
    await new Promise(resolve => server.httpServer.close(resolve));
  }
});


test("student and teacher see categories collapsed when device pushes are off", { timeout: 60000 }, async () => {
  const port = 22287;
  const server = await preview({ preview: { host: "127.0.0.1", port, strictPort: true }, logLevel: "error" });
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
    for (const role of ["student", "teacher"]) {
      const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
      await page.addInitScript(() => {
        localStorage.setItem("uknowapp-auth", "1");
        if (!localStorage.getItem("test-push-initialized")) {
          localStorage.setItem("uknowapp-push-disabled", "1");
          localStorage.setItem("test-push-initialized", "1");
        }
        let permission = "denied";
        Object.defineProperty(Notification, "permission", { get: () => permission });
        window.grantTestPushPermission = () => { permission = "granted"; window.dispatchEvent(new Event("online")); };
        let subscription = null;
        const registration = { active: true, pushManager: {
          getSubscription: async () => subscription,
          subscribe: async () => {
            subscription = {
              endpoint: "https://push.example.test/device",
              toJSON: () => ({ endpoint: "https://push.example.test/device", keys: { p256dh: "test", auth: "test" } }),
              unsubscribe: async () => { subscription = null; return true; },
            };
            return subscription;
          },
        } };
        Object.defineProperty(navigator.serviceWorker, "getRegistration", { value: async () => registration });
      });
      const categories = { chat: { enabled: true }, booking: { enabled: true },
        change: { enabled: true }, reminder: { enabled: role === "student", minutes: 30 },
        ...(role === "student" ? { balance: { enabled: true } } : {}) };
      await page.context().route("**/api/**", async route => {
        const path = new URL(route.request().url()).pathname;
        if (path === "/api/panel/me") return route.fulfill({ json: { id: 1, role, full_name: "Пользователь",
          permissions: ["dialogs.own", "boards.view", ...(role === "teacher" ? ["structure.view"] : [])] } });
        if (path === "/api/view-preferences") return route.fulfill({ json: { values: {} } });
        if (path === "/api/push/public-key") return route.fulfill({ json: { enabled: true, public_key: "AQ" } });
        if (path === "/api/push/subscribe") return route.fulfill({ json: { ok: true } });
        if (path === "/api/push/preferences") return route.fulfill({ json: { categories, participants: [] } });
        if (path.startsWith("/api/push/preferences/")) {
          const category = path.split("/").at(-1);
          categories[category] = route.request().postDataJSON();
          return route.fulfill({ json: categories[category] });
        }
        return route.fulfill({ json: [] });
      });
      await page.goto(`http://127.0.0.1:${port}/settings`);
      const incoming = page.getByRole("group", { name: "Входящие уведомления" });
      await page.locator(".settings-incoming").waitFor({ state: "attached" });
      await page.getByRole("button", { name: "Уведомления отключены в настройках браузера" }).waitFor();
      const checkCollapsed = async () => {
        await page.waitForFunction(() => {
          const panel = document.querySelector(".settings-notifications > .ui-disclosure-panel");
          return panel?.inert && panel.getBoundingClientRect().height === 0 && getComputedStyle(panel).opacity === "0";
        });
        assert.ok(await incoming.evaluate(el => el.closest(".ui-disclosure-panel").inert));
      };
      await checkCollapsed();
      assert.equal(await page.getByRole("combobox", { name: "Пуши участникам", exact: true }).count(), 0);
      assert.equal(categories.booking.enabled, true);
      assert.deepEqual(categories.reminder, { enabled: role === "student", minutes: 30 });
      await page.reload();
      await page.locator(".settings-incoming").waitFor({ state: "attached" });
      const booking = incoming.getByRole("button", { name: "Запись на урок" });
      await checkCollapsed();
      await page.evaluate(() => window.grantTestPushPermission());
      const master = page.getByRole("button", { name: "Включить push-уведомления", exact: true });
      await master.click();
      await page.waitForFunction(() => {
        const button = document.querySelector('[aria-label="Запись на урок"]');
        return button?.getAttribute("aria-pressed") === "true" && !button.disabled;
      });
      assert.equal(await incoming.getByRole("button").count(), role === "student" ? 5 : 4);
      assert.ok(await incoming.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      const reminder = incoming.getByRole("button", { name: "Напоминания об уроках" });
      if (role === "teacher") await reminder.click();
      const interval = incoming.getByRole("combobox", { name: "За сколько напоминать" });
      await interval.click();
      assert.equal(await page.locator("dialog[open]").count(), 0);
      assert.deepEqual(await interval.locator("option").allTextContents(), [
        "За 5 мин.", "За 10 мин.", "За 15 мин.", "За 20 мин.", "За 30 мин.", "За 45 мин.",
        "За 60 мин.", "За 2 часа", "За 3 часа", "За 4 часа", "За 5 часов", "За 6 часов",
        "За 12 часов", "За 24 часа",
      ]);
      await interval.locator('option[value="10"]').click();
      await page.waitForFunction(() => {
        const trigger = document.querySelector('[aria-label="За сколько напоминать"]');
        return !trigger?.disabled && trigger?.value === "10";
      });
      await Promise.all([
        page.waitForResponse(response => response.url().endsWith("/api/push/preferences/booking") && response.request().method() === "PUT"),
        booking.click(),
      ]);
      await page.waitForFunction(() => {
        const button = document.querySelector('[aria-label="Запись на урок"]');
        return button?.getAttribute("aria-pressed") === "false" && !button.disabled;
      });
      assert.equal(categories.booking.enabled, false);
      assert.deepEqual(categories.reminder, { enabled: true, minutes: 10 });
      // Hold the first write open to reproduce the visible flicker on slow connections.
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      let held = false;
      await page.route("**/api/push/preferences/reminder", async route => {
        const payload = route.request().postDataJSON();
        if (!held) {
          held = true;
          await gate;
        }
        categories.reminder = payload;
        return route.fulfill({ json: payload });
      });
      const chat = incoming.getByRole("button", { name: "Сообщения в чатах" });
      const chatAppearance = await chat.evaluate(el => [getComputedStyle(el).opacity, getComputedStyle(el).cursor]);
      await Promise.all([
        page.waitForRequest(request => request.url().endsWith("/api/push/preferences/reminder") && request.method() === "PUT"),
        reminder.click(),
      ]);
      assert.equal(await reminder.getAttribute("aria-pressed"), "false");
      assert.ok(await reminder.isEnabled());
      assert.deepEqual(await chat.evaluate(el => [getComputedStyle(el).opacity, getComputedStyle(el).cursor]), chatAppearance);
      assert.equal(await reminder.evaluate(el => getComputedStyle(el).cursor), "pointer");
      assert.equal(await reminder.evaluate(el => getComputedStyle(el).transitionDuration), "0s");
      assert.ok(await chat.isEnabled());
      const saved = page.waitForResponse(response => response.url().endsWith("/api/push/preferences/reminder") &&
        response.request().postDataJSON().enabled === true);
      await reminder.click();
      assert.equal(await reminder.getAttribute("aria-pressed"), "true");
      assert.ok(await interval.isEnabled());
      release();
      await saved;
      assert.deepEqual(categories.reminder, { enabled: true, minutes: 10 });
      assert.equal(await reminder.getAttribute("aria-pressed"), "true");

      // A rejected write restores only the failed setting; unrelated controls stay usable.
      await page.unroute("**/api/push/preferences/reminder");
      await page.route("**/api/push/preferences/reminder", route => route.fulfill({
        status: 503, json: { detail: "Не удалось сохранить напоминание" },
      }));
      await reminder.click();
      await page.getByRole("alert").filter({ hasText: "Не удалось сохранить напоминание" }).waitFor();
      assert.equal(await reminder.getAttribute("aria-pressed"), "true");
      assert.ok(await interval.isEnabled());
      assert.ok(await chat.isEnabled());
      assert.deepEqual(await chat.evaluate(el => [getComputedStyle(el).opacity, getComputedStyle(el).cursor]), chatAppearance);
      assert.deepEqual(categories.reminder, { enabled: true, minutes: 10 });
      await page.close();
    }
  } finally {
    await browser?.close();
    await new Promise(resolve => server.httpServer.close(resolve));
  }
});
