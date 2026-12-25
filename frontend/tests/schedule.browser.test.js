import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { chromium } from "playwright";
import { preview } from "vite";

test("admin grants a lesson and teacher opens a slot that the student sees immediately", { timeout: 60000 }, async () => {
  const port = 22274;
  const clients = new Set();
  const events = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    response.write(": connected\n\n");
    clients.add(response);
    response.on("close", () => clients.delete(response));
  });
  events.listen(0, "127.0.0.1");
  await once(events, "listening");
  const server = await preview({ preview: { host: "127.0.0.1", port, strictPort: true,
    proxy: { "/api/panel/events": `http://127.0.0.1:${events.address().port}` } }, logLevel: "error" });
  const publish = () => {
    for (const client of clients) client.write('event: update\ndata: {"schedule_changed":true}\n\n');
  };
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  let slot, destination;
  let credits = 0;
  let rejectLoad = true;
  let releaseParticipantLoad;
  const participantLoad = new Promise(resolve => { releaseParticipantLoad = resolve; });
  const actions = [];
  const timezonePreferences = new Map();
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(12, 0, 0, 0);
  const localStart = new Date(tomorrow.getTime() - tomorrow.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

  async function calendar(role) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.addInitScript(() => localStorage.setItem("uknowapp-auth", "1"));
    await page.route("**/api/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/panel/events") return route.fallback();
      if (url.pathname === "/api/panel/me") {
        return route.fulfill({ json: { id: role === "teacher" ? 11 : 12, role, full_name: "Пользователь",
          permissions: ["dialogs.own", "boards.view", "structure.view",
            ...(role === "admin" ? ["school.manage", "users.manage"] : [])] } });
      }
      if (url.pathname === "/api/view-preferences") {
        const key = "value:settings.timezone";
        const value = route.request().method() === "PATCH" ? route.request().postDataJSON().values[key] : undefined;
        if (value !== undefined) timezonePreferences.set(role, value);
        return route.fulfill({ json: { values: timezonePreferences.has(role) ? { [key]: timezonePreferences.get(role) } : {} } });
      }
      if (url.pathname === "/api/admin/users") {
        return route.fulfill({ json: [
          { id: 12, role: "student", full_name: "Тестовый ученик" },
          { id: 13, role: "student", full_name: "Другой ученик" },
          { id: 15, role: "student", full_name: "Ученик без занятий" },
          { id: 11, role: "teacher", full_name: "Тестовый учитель" },
        ] });
      }
      if (url.pathname === "/api/admin/overview") return route.fulfill({ json: { teachers: [], counts: {} } });
      if (url.pathname === "/api/schedule/students/12/grants") {
        actions.push("grant");
        assert.equal(route.request().postDataJSON().expected_purchased, credits);
        credits += route.request().postDataJSON().quantity;
        publish();
        return route.fulfill({ json: { ok: true } });
      }
      if (url.pathname === "/api/schedule/students/12/corrections") {
        const { expected_purchased, quantity } = route.request().postDataJSON();
        assert.equal(expected_purchased, credits);
        assert.equal(quantity, -1);
        credits += quantity;
        publish();
        return route.fulfill({ json: { ok: true } });
      }
      if (url.pathname === "/api/schedule") {
        if (role === "admin" && rejectLoad) {
          return route.fulfill({ status: 503, json: { detail: "Расписание временно недоступно" } });
        }
        if (role === "admin" && url.searchParams.get("participant_id") === "13") {
          await participantLoad;
          return route.fulfill({ json: {
            slots: url.searchParams.get("include_slots") === "false" ? [] : [{
              id: "other-student-slot", teacher_id: 11, status: "booked", revision: 1, can_change: true,
              starts_at: new Date(tomorrow.getTime() + 7200000).toISOString(),
              ends_at: new Date(tomorrow.getTime() + 10200000).toISOString(),
            }, {
              id: "early-student-slot", teacher_id: 11, status: "booked", revision: 1, can_change: true,
              starts_at: new Date(tomorrow.getTime() - 7 * 3600000).toISOString(),
              ends_at: new Date(tomorrow.getTime() - 7 * 3600000 + 3000000).toISOString(),
            }],
            counters: { purchased: 5, active: 2, available: 3, past: 0 },
          } });
        }
        if (role === "admin" && url.searchParams.get("participant_id") === "15") {
          return route.fulfill({ json: { slots: [], counters: { purchased: 0, active: 0, available: 0, past: 0 } } });
        }
        const booked = slot?.status === "booked";
        return route.fulfill({ json: { slots: [slot, destination].filter(Boolean), queue: [],
          counters: { purchased: credits, active: Number(booked), available: credits - Number(booked), past: 0 } } });
      }
      if (url.pathname.startsWith("/api/schedule/slots")) {
        const body = route.request().postDataJSON();
        if (route.request().method() === "POST") {
          actions.push("open");
          slot = { ...body, teacher_id: 11, status: "open", revision: 1, can_change: true };
        } else {
          assert.equal(body.revision, slot.revision);
          actions.push(body.action);
          if (body.action === "move") {
            assert.equal(body.target_id, destination.id);
            assert.equal(body.target_revision, destination.revision);
            assert.equal(body.starts_at, destination.starts_at);
            const previous = slot;
            slot = { ...destination, status: "booked", revision: destination.revision + 1 };
            destination = { ...previous, status: "open", revision: previous.revision + 1 };
          } else {
            slot = { ...slot, status: body.action === "book" ? "booked" : "open", revision: slot.revision + 1 };
          }
        }
        publish();
        return route.fulfill({ json: { ok: true } });
      }
      return route.fulfill({ json: [] });
    });
    const eventConnection = role === "student"
      ? page.waitForResponse(response => response.url().endsWith("/api/panel/events") && response.ok()) : null;
    await page.goto(`http://127.0.0.1:${port}/schedule`);
    await eventConnection;
    return page;
  }

  async function checkLayout(page) {
    for (const width of [320, 390, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await page.waitForTimeout(300);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
        [...document.querySelectorAll("dialog[open], .schedule-calendar-frame, .schedule-participant-detail")].every(el => {
          const rect = el.getBoundingClientRect();
          return rect.left >= 0 && rect.right <= innerWidth && el.scrollWidth <= el.clientWidth + 1;
        })), `Overflow at ${width}px`);
    }
  }

  try {
    const admin = await calendar("admin");
    await admin.getByRole("button", { name: "Ученики", exact: true }).click();
    await admin.getByRole("button", { name: "Тестовый ученик", exact: true }).click();
    const retry = admin.getByRole("button", { name: "Повторить загрузку" });
    await retry.waitFor();
    rejectLoad = false;
    await retry.click();
    await retry.waitFor({ state: "hidden" });
    await admin.getByRole("button", { name: "Начислить занятия", exact: true }).click();
    await checkLayout(admin);
    await admin.getByLabel("Количество занятий").fill("2");
    await admin.getByRole("dialog").getByRole("button", { name: "Применить", exact: true }).click();
    await admin.getByRole("dialog").waitFor({ state: "hidden" });
    assert.equal(credits, 2);
    await admin.getByRole("button", { name: "Снять занятия", exact: true }).click();
    await checkLayout(admin);
    await admin.getByLabel("Количество занятий").fill("1");
    await admin.getByRole("dialog").getByRole("button", { name: "Применить", exact: true }).click();
    await admin.getByRole("dialog").waitFor({ state: "hidden" });
    assert.equal(credits, 1);
    assert.equal(await admin.getByRole("button", { name: "Открыть слот", exact: true }).count(), 0);
    await admin.getByRole("button", { name: "Учителя", exact: true }).click();
    await admin.getByRole("button", { name: "Тестовый учитель", exact: true }).click();
    for (const width of [1500, 1800, 2100]) {
      await admin.setViewportSize({ width, height: 900 });
      await admin.waitForFunction(() => {
        const calendars = [...document.querySelectorAll(".schedule-calendar-frame")];
        if (calendars.length !== 2) return false;
        return Math.abs(calendars[0].getBoundingClientRect().top - calendars[1].getBoundingClientRect().top) < 1;
      });
      assert.deepEqual(await admin.locator(".schedule-participant-counters--teacher dt").allTextContents(),
        ["Открытые слоты", "Уроки в очереди", "Активные записи", "Проведённые уроки"]);
      assert.ok(await admin.locator(".schedule-counter").evaluateAll(counters => counters.every(counter => {
        const label = counter.querySelector("dt");
        const count = counter.querySelector("dd");
        return label.getBoundingClientRect().right <= count.getBoundingClientRect().left &&
          getComputedStyle(label).whiteSpace === "nowrap";
      })), `Counter text overlaps at ${width}px`);
    }
    await checkLayout(admin);
    await admin.getByRole("button", { name: "Развернуть календарь" }).first().click();
    const grantButton = admin.getByRole("button", { name: "Начислить занятия", exact: true });
    const correctionButton = admin.getByRole("button", { name: "Снять занятия", exact: true });
    const balanceButtons = admin.locator(".schedule-summary .modal-actions > .btn");
    const appearance = () => balanceButtons.evaluateAll(buttons => buttons.map(button => {
      const style = getComputedStyle(button);
      return [style.opacity, style.backgroundColor, style.color, style.borderColor];
    }));
    await admin.mouse.move(0, 0);
    await admin.waitForFunction(() => [...document.querySelectorAll(".schedule-summary .modal-actions > .btn")]
      .every(button => !button.disabled && button.getAttribute("aria-disabled") !== "true"));
    await admin.waitForTimeout(200);
    const beforeSwitch = await appearance();
    const switching = admin.waitForRequest(request =>
      new URL(request.url()).searchParams.get("participant_id") === "13");
    await admin.getByRole("button", { name: "Другой ученик", exact: true }).click();
    const request = await switching;
    assert.notEqual(new URL(request.url()).searchParams.get("include_slots"), "false");
    assert.equal(await admin.locator("#schedule-calendar-students").getAttribute("aria-hidden"), "false");
    await admin.waitForFunction(() => [...document.querySelectorAll(".schedule-summary .modal-actions > .btn")]
      .every(button => button.getAttribute("aria-disabled") === "true"));
    await admin.waitForTimeout(250);
    assert.deepEqual(await appearance(), beforeSwitch, "Balance actions must retain their appearance during a slow participant switch");
    assert.ok(await grantButton.isDisabled());
    assert.ok(await correctionButton.isDisabled());
    // Also verify that the handlers reject a programmatic click while loading.
    await balanceButtons.evaluateAll(buttons => buttons.forEach(button => button.click()));
    assert.equal(await admin.locator("dialog[open]").count(), 0);
    releaseParticipantLoad();
    await admin.waitForFunction(() => [...document.querySelectorAll(".schedule-summary .modal-actions > .btn")]
      .every(button => !button.disabled && button.getAttribute("aria-disabled") !== "true"));
    assert.deepEqual(await appearance(), beforeSwitch);
    const adminCalendar = admin.locator("#schedule-calendar-students");
    await adminCalendar.getByRole("button", { name: /14:00/ }).waitFor();
    const earlySlot = adminCalendar.getByRole("button", { name: /05:00/ });
    await earlySlot.waitFor();
    await earlySlot.scrollIntoViewIfNeeded();
    assert.ok(await earlySlot.evaluate(block => {
      const region = block.closest(".schedule-calendar-scroll");
      region.scrollIntoView({ block: "start", inline: "nearest" });
      region.scrollTop = 5 * 36 + 12;
      const slotRect = block.getBoundingClientRect();
      const headers = [...region.querySelectorAll(".schedule-calendar-day")];
      const header = headers.find(day => {
        const rect = day.getBoundingClientRect();
        return slotRect.left >= rect.left && slotRect.left < rect.right;
      });
      const rect = header.getBoundingClientRect();
      const x = Math.max(slotRect.left, region.getBoundingClientRect().left + 60) + 3;
      const y = Math.max(slotRect.top, rect.top) + 3;
      return slotRect.top < rect.bottom && y < rect.bottom &&
        document.elementFromPoint(x, y)?.closest(".schedule-calendar-day") === header;
    }), "The sticky date header must cover overlapping lesson blocks");
    await grantButton.click();
    await admin.getByRole("heading", { name: "Начислить занятия · Другой ученик" }).waitFor();
    await admin.getByRole("dialog").getByRole("button", { name: "Отмена", exact: true }).click();
    await admin.getByRole("button", { name: "Ученик без занятий", exact: true }).click();
    await admin.waitForFunction(() => {
      const button = [...document.querySelectorAll(".schedule-summary .modal-actions > .btn")].at(1);
      return button?.disabled && button.getAttribute("aria-disabled") !== "true";
    });
    assert.ok(await grantButton.isEnabled());
    await admin.getByRole("button", { name: "Тестовый ученик", exact: true }).click();
    await admin.waitForFunction(() => [...document.querySelectorAll(".schedule-summary .modal-actions > .btn")]
      .every(button => !button.disabled && button.getAttribute("aria-disabled") !== "true"));
    assert.equal(await admin.locator("#schedule-calendar-students").getAttribute("aria-hidden"), "false");
    await admin.reload();
    await admin.locator("#schedule-calendar-students[aria-hidden=false]").waitFor();
    await admin.locator(".schedule-participant-option[aria-pressed=true]").nth(1).waitFor();
    assert.equal(await admin.locator(".schedule-participant-option[aria-pressed=true]").count(), 2);
    assert.equal(await admin.locator("#schedule-calendar-teachers").getAttribute("aria-hidden"), "true");
    await admin.goto(`http://127.0.0.1:${port}/`);
    await admin.waitForURL("**/schedule");
    await admin.locator("#schedule-calendar-students[aria-hidden=false]").waitFor();

    // Test a continuous gesture that begins inside the calendar and crosses
    // either boundary. The remainder must reach the actual outer scroller.
    async function checkScrollHandoff(installed, touch, direction) {
      const state = await adminCalendar.evaluate((region, { installed, direction }) => {
        const outer = installed || innerWidth > 1024
          ? document.querySelector(".workspace-content") : document.scrollingElement;
        const top = installed || innerWidth > 1024
          ? outer.getBoundingClientRect().top : document.querySelector(".sidebar").getBoundingClientRect().bottom;
        outer.scrollTop += region.getBoundingClientRect().top - top - 42;
        const max = region.scrollHeight - region.clientHeight;
        region.scrollTop = direction > 0 ? max - 12 : 12;
        const rect = region.getBoundingClientRect();
        return {
          outer: outer.scrollTop, max,
          x: Math.round(rect.left + rect.width * 0.6),
          y: Math.round(Math.max(rect.top, top) + 180),
        };
      }, { installed, direction });
      if (touch) {
        const session = await admin.context().newCDPSession(admin);
        await session.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
        await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: state.x, y: state.y }] });
        for (let step = 1; step <= 4; step++) {
          await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [
            { x: state.x, y: state.y - direction * step * 25 },
          ] });
        }
        await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await session.detach();
      } else {
        await admin.mouse.move(state.x, state.y);
        await admin.mouse.wheel(0, direction * 100);
      }
      await admin.waitForFunction(({ installed, direction, state }) => {
        const region = document.querySelector("#schedule-calendar-students");
        const outer = installed || innerWidth > 1024
          ? document.querySelector(".workspace-content") : document.scrollingElement;
        return Math.abs(region.scrollTop - (direction > 0 ? state.max : 0)) <= 1 &&
          direction * (outer.scrollTop - state.outer) >= 55;
      }, { installed, direction, state }, { timeout: 5000 });
    }
    await admin.emulateMedia({ reducedMotion: "reduce" });
    await admin.setViewportSize({ width: 1280, height: 600 });
    for (const direction of [1, -1]) await checkScrollHandoff(false, false, direction);
    await admin.setViewportSize({ width: 390, height: 700 });
    for (const direction of [1, -1]) await checkScrollHandoff(false, true, direction);
    // Installed mobile mode uses the section's scroll container instead of the document.
    await admin.evaluate(() => {
      Object.defineProperty(navigator, "standalone", { configurable: true, value: true });
      window.dispatchEvent(new Event("resize"));
    });
    await admin.waitForFunction(() => document.documentElement.hasAttribute("data-workspace-installed"));
    for (const direction of [1, -1]) await checkScrollHandoff(true, true, direction);
    assert.equal(await admin.evaluate(() => window.scrollY), 0);
    await admin.setViewportSize({ width: 1280, height: 900 });
    const settings = () => admin.getByRole("button", { name: "Настройки", exact: true }).filter({ visible: true }).click();
    const timezoneSelect = admin.getByLabel("Часовой пояс");
    await settings();
    assert.equal(await timezoneSelect.inputValue(), "auto");
    const savedTimezone = admin.waitForResponse(response => response.url().endsWith("/api/view-preferences") &&
      response.request().method() === "PATCH" && response.request().postDataJSON().values["value:settings.timezone"] === "7");
    await timezoneSelect.selectOption("7");
    await savedTimezone;
    await admin.reload();
    await settings();
    assert.equal(await timezoneSelect.inputValue(), "7");
    await admin.close();
    // A fresh browser context has no local settings and restores the account value from the server.
    const newDevice = await calendar("admin");
    await newDevice.getByRole("button", { name: "Настройки", exact: true }).filter({ visible: true }).click();
    assert.equal(await newDevice.getByLabel("Часовой пояс").inputValue(), "7");
    const savedAuto = newDevice.waitForResponse(response => response.url().endsWith("/api/view-preferences") &&
      response.request().method() === "PATCH" && response.request().postDataJSON().values["value:settings.timezone"] === "auto");
    await newDevice.getByLabel("Часовой пояс").selectOption("auto");
    await savedAuto;
    await newDevice.reload();
    await newDevice.getByRole("button", { name: "Настройки", exact: true }).filter({ visible: true }).click();
    assert.equal(await newDevice.getByLabel("Часовой пояс").inputValue(), "auto");
    await newDevice.close();

    const student = await calendar("student");
    assert.equal(await student.getByRole("button", { name: /Свободное,.*12:00/ }).count(), 0);
    const teacher = await calendar("teacher");
    assert.equal(await teacher.getByRole("button", { name: "Открыть слот", exact: true }).count(), 0);
    const expand = teacher.getByRole("button", { name: "Развернуть календарь" });
    if (await expand.count()) await expand.click();
    const track = teacher.locator(`[data-calendar-date="${localStart.slice(0, 10)}"]`);
    await track.waitFor({ state: "visible" });
    const bounds = await track.boundingBox();
    await track.click({ position: { x: bounds.width / 2, y: bounds.height / 2 } });
    await checkLayout(teacher);
    await teacher.getByRole("button", { name: /Свободное,.*12:00/ }).waitFor();
    await teacher.getByRole("button", { name: /Свободное,.*12:00/ }).click();
    const closeSlot = teacher.getByRole("alertdialog");
    await closeSlot.getByText("Закрыть свободный слот?", { exact: true }).waitFor();
    assert.equal(await closeSlot.getByRole("button", { name: "Перенести слот" }).count(), 0);
    assert.equal(await closeSlot.locator(".schedule-lesson-range").textContent(), "12:00 – 12:50");
    assert.equal(await closeSlot.locator(".schedule-lesson-duration").textContent(), "50 мин");
    await teacher.setViewportSize({ width: 320, height: 800 });
    assert.ok(await closeSlot.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await closeSlot.getByRole("button", { name: "Отмена", exact: true }).click();
    await closeSlot.waitFor({ state: "hidden" });
    await teacher.close();

    await student.getByRole("button", { name: /Свободное,.*12:00/ }).waitFor({ timeout: 5000 });
    assert.equal(await student.getByRole("button", { name: "Открыть слот", exact: true }).count(), 0);
    await student.getByRole("button", { name: /Свободное,.*12:00/ }).click();
    await checkLayout(student);
    await student.setViewportSize({ width: 390, height: 844 });
    await student.getByRole("button", { name: "Назад" }).click();
    assert.deepEqual(actions, ["grant", "open"]);
    await student.getByRole("button", { name: /Свободное,.*12:00/ }).click();
    destination = { ...slot, id: "another-slot", starts_at: new Date(tomorrow.getTime() + 3600000).toISOString() };
    await student.getByRole("button", { name: "Записаться", exact: true }).click();
    await student.getByRole("button", { name: /Вы записаны,.*12:00/ }).click();
    await student.getByRole("button", { name: "Перенести занятие", exact: true }).click();
    await student.getByRole("button", { name: /Свободное,.*13:00/ }).click();
    await student.getByRole("button", { name: "Перенести", exact: true }).click();
    await student.getByRole("button", { name: /Вы записаны,.*13:00/ }).click();
    await student.setViewportSize({ width: 320, height: 800 });
    const cancelBooking = student.getByRole("button", { name: "Отменить", exact: true });
    assert.ok(await cancelBooking.evaluate(button => button.scrollWidth <= button.clientWidth + 1));
    await cancelBooking.click();
    await student.getByRole("button", { name: /Свободное,.*12:00/ }).waitFor();
    await student.getByRole("button", { name: /Свободное,.*13:00/ }).waitFor();
    assert.deepEqual(actions, ["grant", "open", "book", "move", "cancel"]);
    const days = student.locator("[data-calendar-date]");
    const calendarRegion = student.getByRole("region", { name: "Календарь по датам" });
    for (const direction of [1, 1, 1, -1, -1, -1]) {
      const first = await days.first().getAttribute("data-calendar-date");
      const target = await calendarRegion.evaluate((region, side) => {
        region.scrollLeft = side > 0 ? region.scrollWidth - region.clientWidth : 0;
        const tracks = [...region.querySelectorAll("[data-calendar-date]")];
        const width = tracks[0].getBoundingClientRect().width;
        return tracks[Math.floor(region.scrollLeft / width)].dataset.calendarDate;
      }, direction);
      await student.waitForFunction(
        (initial) => document.querySelector("[data-calendar-date]")?.dataset.calendarDate !== initial,
        first,
      );
      await student.waitForFunction((wanted) => {
        const region = document.querySelector(".schedule-calendar-scroll");
        const tracks = [...region.querySelectorAll("[data-calendar-date]")];
        const width = tracks[0].getBoundingClientRect().width;
        return tracks[Math.floor(region.scrollLeft / width)]?.dataset.calendarDate === wanted;
      }, target);
      assert.equal(await days.count(), 42);
    }
    await student.getByRole("button", { name: "Вернуться к текущей дате" }).click();
    await student.getByRole("button", { name: /Свободное,.*12:00/ }).waitFor();

  } finally {
    releaseParticipantLoad();
    await browser.close();
    events.closeAllConnections();
    events.close();
    await new Promise((resolve, reject) => server.httpServer.close(error => error ? reject(error) : resolve()));
  }
});
