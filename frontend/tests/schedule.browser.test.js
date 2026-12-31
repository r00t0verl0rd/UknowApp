import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { chromium } from "playwright";
import { preview } from "vite";

test("admin grants a lesson and teacher opens a slot that the student sees immediately", { timeout: 120000 }, async () => {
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
  let slot;
  let credits = 0;
  let rejectLoad = true;
  let releaseParticipantLoad;
  const participantLoad = new Promise(resolve => { releaseParticipantLoad = resolve; });
  const actions = [];
  const timezonePreferences = new Map();
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(12, 0, 0, 0);
  const futureSlots = [0, 3600000, 7200000, 10800000, 86400000].map((delta, index) => {
    const start = new Date(tomorrow.getFullYear(), tomorrow.getMonth() + 2, 15, 12).getTime() + delta;
    return { id: "future-" + index, teacher_id: 11, teacher_name: "Тестовый учитель", status: "open",
      revision: 1, can_change: true, starts_at: new Date(start).toISOString(),
      ends_at: new Date(start + 3000000).toISOString() };
  });
  const localStart = new Date(tomorrow.getTime() - tomorrow.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

  async function calendar(role, viewport = { width: 1280, height: 900 }, saved = null) {
    const page = await browser.newPage({ viewport });
    await page.addInitScript(saved => {
      localStorage.setItem("uknowapp-auth", "1");
      if (saved) localStorage.setItem("uknowapp-view-sync-v1:values:admin:12", JSON.stringify(saved));
    }, saved);
    await page.route("**/api/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/panel/events") return route.fallback();
      if (url.pathname === "/api/panel/me") {
        return route.fulfill({ json: { id: role === "teacher" ? 11 : 12, role, full_name: "Пользователь",
          permissions: ["dialogs.own", "boards.view", "structure.view",
            ...(role === "admin" ? ["school.manage", "users.manage"] : [])] } });
      }
      if (url.pathname === "/api/push/preferences") {
        return route.fulfill({ json: { categories: {
          chat: { enabled: true }, booking: { enabled: false, participant_ids: null },
          change: { enabled: false, participant_ids: null },
        }, participants: [] } });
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
          { id: 15, role: "student", full_name: "Ученик без уроков" },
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
      if (url.pathname === "/api/schedule/settings") {
        assert.equal(role, "admin");
        return route.fulfill({ json: { change_notice_hours: 5 } });
      }
      if (url.pathname === "/api/schedule") {
        if (role === "admin" && rejectLoad) {
          return route.fulfill({ status: 503, json: { detail: "Расписание временно недоступно" } });
        }
        if (role === "admin" && url.searchParams.get("participant_id") === "13") {
          await participantLoad;
          return route.fulfill({ json: {
            slots: url.searchParams.get("include_slots") === "false" ? [] : [{
              id: "other-student-slot", teacher_id: 11, status: "booked", revision: 1, can_change: true, student_name: "Александрова Александра",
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
        const isTeacher = role === "teacher" || url.searchParams.get("participant_id") === "11";
        const openSlots = slot?.status === "open" ? [{ ...slot, teacher_name: "Тестовый учитель",
          ends_at: slot.ends_at ?? new Date(Date.parse(slot.starts_at) + 3000000).toISOString() }]
          : !slot && isTeacher ? futureSlots : [];
        return route.fulfill({ json: { change_notice_hours: 5, slots: [slot].filter(item => item && item.status !== "closed"), open_slots: openSlots, queue: [],
          counter_details: role === "teacher" || url.searchParams.get("participant_id") === "11"
            ? { open: openSlots.map(slot => Date.parse(slot.starts_at) / 1000), queue: [
              { id: 12, name: "Тестовый ученик", count: 1 },
              { id: 13, name: "Семёнов Другой", count: 3 },
              { id: 15, name: "Ученик без уроков", count: 0 },
              { id: 16, name: "Александрова Екатерина", count: 10 },
              { id: 17, name: "Иванова Анна", count: 2 },
              { id: 18, name: "Петров Пётр", count: 4 },
            ], active: [{ name: "Веденеева Екатерина", count: 1 }], past: [{ name: "Александрова Екатерина", count: 3 }] } : {},
          counters: { open: openSlots.length, purchased: credits, active: Number(booked), available: credits - Number(booked), past: role === "teacher" || url.searchParams.get("participant_id") === "11" ? 3 : 0 } } });
      }
      if (url.pathname.startsWith("/api/schedule/slots")) {
        const body = route.request().postDataJSON();
        if (route.request().method() === "POST") {
          if (role === "admin") assert.equal(body.teacher_id, 11);
          actions.push("open");
          slot = { ...body, teacher_id: 11, status: "open", revision: 1, can_change: true };
        } else {
          assert.equal(body.revision, slot.revision);
          if (["teacher", "admin"].includes(role) && body.action === "book") assert.equal(body.student_id, 12);
          actions.push(body.action);
          if (body.action === "move") {
            assert.ok(["teacher", "admin"].includes(role), "Only staff can move a booking");
            assert.equal(slot.status, actions.includes("cancel_and_close") ? "open" : "booked");
            assert.equal(Date.parse(body.starts_at), tomorrow.getTime() + (role === "admin" && slot.status === "booked" ? 2 : 1) * 3600000);
            slot = { ...slot, starts_at: body.starts_at, ends_at: new Date(Date.parse(body.starts_at) + 3000000).toISOString(),
              revision: slot.revision + 1 };
          } else {
            slot = { ...slot, status: body.action === "book" ? "booked" : ["close", "cancel_and_close"].includes(body.action) ? "closed" : "open", revision: slot.revision + 1 };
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

  async function checkLessonColor(slot, status) {
    const colors = await slot.evaluate(el => {
      const root = document.documentElement;
      const previous = root.dataset.theme;
      try {
        return ["light", "dark-soft"].map(theme => {
          root.dataset.theme = theme;
          for (const transition of el.getAnimations()) transition.finish();
          const style = getComputedStyle(el);
          return { rgb: style.backgroundColor.match(/\d+/g).map(Number), glow: style.boxShadow };
        });
      } finally {
        if (previous === undefined) delete root.dataset.theme;
        else root.dataset.theme = previous;
      }
    });
    if (status !== "live") assert.notDeepEqual(colors[0].rgb, colors[1].rgb);
    for (const { rgb: [r, g, b], glow } of colors) {
      const palette = {
        open: [[214, 232, 196], [41, 61, 64]],
        booked: [[255, 214, 173], [57, 51, 47]],
        live: [[255, 130, 40]],
        past: [[244, 205, 215], [56, 48, 62]],
      };
      assert.ok(palette[status].some(([red, green, blue]) => r === red && g === green && b === blue),
        `Unexpected ${status} color: ${r}, ${g}, ${b}`);
      assert.equal(glow === "none", status === "past");
    }
  }

  async function checkCounterPalette(page) {
    const palettes = await page.locator(".schedule-counter").evaluateAll(counters => {
      const root = document.documentElement;
      const previous = root.getAttribute("data-theme");
      try {
        return ["light", "dark-soft"].map(theme => {
          root.setAttribute("data-theme", theme);
          return counters.map(counter => {
            const style = getComputedStyle(counter);
            const label = getComputedStyle(counter.querySelector("dt"));
            const value = getComputedStyle(counter.querySelector(".ui-count-badge"));
            if (value.borderWidth !== "1px" || value.backgroundColor === "rgba(0, 0, 0, 0)" ||
                value.height !== "22px" || value.minWidth !== "22px" || parseFloat(value.borderRadius) < 11 ||
                value.alignItems !== "center" || value.justifyContent !== "center" || style.boxShadow !== "none") {
              throw new Error("Expected a centered message-style count badge: " + counter.dataset.counter);
            }
            return [style.backgroundColor, style.borderColor, label.color];
          });
        });
      } finally {
        if (previous === null) root.removeAttribute("data-theme");
        else root.setAttribute("data-theme", previous);
      }
    });
    for (const palette of palettes) {
      assert.ok([4, 5].includes(palette.length));
      assert.equal(new Set(palette.map(colors => colors[0])).size, palette.length, "Each statistic has its own background");
      assert.equal(new Set(palette.map(colors => colors[2])).size, palette.length, "Each statistic has its own label tone");
      for (const colors of palette) assert.ok(colors.every(color => /^(rgb|oklch|color)\(/.test(color)), "Resolved theme colors");
    }
    assert.notDeepEqual(palettes[0], palettes[1], "Colors adapt to the selected theme");
    return palettes;
  }

  async function checkPersonalCounters(page, role, adminPalette) {
    const grid = page.locator(".schedule-participant-counters--" + role);
    await grid.waitFor();
    assert.deepEqual(await checkCounterPalette(page), adminPalette, role + " uses the administrator palette in both themes");
    const keys = role === "teacher" ? ["open", "queue", "active", "past"] : ["remaining", "available", "active", "past", "open"];
    const columnsSeen = new Set();
    for (const width of [320, 540, 1280, 1800]) {
      await page.setViewportSize({ width, height: 900 });
      const layout = await grid.evaluate(el => ({
        columns: getComputedStyle(el).gridTemplateColumns.split(" ").length,
        order: Array.from(el.children).map(item => {
          const { top, left } = item.getBoundingClientRect();
          return { key: item.dataset.counter, top, left };
        }).sort((a, b) => a.top - b.top || a.left - b.left).map(item => item.key),
      }));
      columnsSeen.add(layout.columns);
      const expectedOrder = [keys[0], keys[2], keys[1], ...keys.slice(3)];
      assert.deepEqual(layout.order, expectedOrder, role + " uses administrator counter order at " + width + "px");
    }
    assert.deepEqual([...columnsSeen].sort(), [2, 4], role + " uses all responsive layouts");
    await page.setViewportSize({ width: 1280, height: 900 });
  }

  async function checkLayout(page) {
    for (const width of [320, 390, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await page.waitForTimeout(300);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
        [...document.querySelectorAll("dialog[open], .schedule-balance-popover, .schedule-balance-counter, .schedule-calendar-frame, .schedule-participant-detail")].every(el => {
          const rect = el.getBoundingClientRect();
          return rect.left >= 0 && rect.right <= innerWidth && el.scrollWidth <= el.clientWidth + 1;
        })), `Overflow at ${width}px`);
    }
  }

  try {
    const mover = await calendar("student", { width: 375, height: 812 });
    const quota = { limit: 5, remaining: 5, resets_at: Date.now() / 1000 + 86400 };
    const booking = { id: "original", revision: 1, teacher_id: 11, starts_at: tomorrow.toISOString(), status: "booked", can_change: true };
    const destination = { ...booking, id: "next", status: "open", starts_at: new Date(tomorrow.getTime() + 7200000).toISOString() };
    await mover.route("**/api/schedule?**", route => route.fulfill({ json: {
      move_quota: quota, slots: [booking],
      open_slots: [destination, { ...destination, id: "other-teacher", teacher_id: 14 },
        { ...destination, id: "restricted", can_change: false }],
      counters: { purchased: 1, active: 1, available: 0, past: 0 },
    } }));
    await mover.route("**/api/schedule/slots/original", route => {
      const body = route.request().postDataJSON();
      assert.equal(body.action, "move");
      assert.equal(body.target_id, destination.id);
      assert.equal(body.target_revision, 1);
      assert.equal(body.starts_at, destination.starts_at);
      quota.remaining--;
      return route.fulfill({ json: { ok: true, move_quota: quota } });
    });
    await mover.locator(".schedule-calendar-scroll").waitFor();
    await mover.reload();
    await mover.locator(".schedule-free-time-block.is-booked").click();
    const modal = mover.getByRole("dialog", { name: "Мой урок" });
    assert.match(await modal.locator(".schedule-move-pills").textContent(), /5 из 5.*сброс:/);
    const move = modal.getByRole("button", { name: "Перенести", exact: true });
    const targetTime = modal.locator(".schedule-open-slot");
    assert.ok(await move.isDisabled());
    assert.equal(await targetTime.count(), 1, "Only eligible times with the same teacher appear");
    await targetTime.click();
    assert.equal(await targetTime.getAttribute("aria-pressed"), "true");
    assert.match(await modal.locator(".schedule-slot-selection").textContent(), /14:00/);
    assert.equal(await modal.getByRole("button", { name: "Отменить запись" }).count(), 0);
    assert.equal(quota.remaining, 5);
    await move.click();
    await modal.waitFor({ state: "hidden" });
    assert.match(await mover.locator(".schedule-move-receipt").textContent(), /Урок перенесён.*4 из 5.*сброс:/);
    await mover.close();

    const admin = await calendar("admin");
    const balanceButton = admin.getByRole("button", { name: "Уроки — изменить баланс", exact: true });
    const picker = admin.getByRole("group", { name: "Список участников" });
    const search = admin.getByRole("searchbox", { name: "Поиск участника по имени" });
    await picker.getByRole("button", { name: "Тестовый ученик", exact: true }).waitFor();
    assert.ok(await balanceButton.isDisabled());
    assert.equal((await balanceButton.innerText()).trim(), "Уроки");
    assert.equal(await balanceButton.locator(":scope > svg.lucide-plus-minus[aria-hidden=true]").count(), 1);
    assert.deepEqual(await picker.getByRole("button").allTextContents(),
      ["Другой ученик", "Тестовый ученик", "Ученик без уроков", "Тестовый учитель"]);
    assert.equal(await picker.locator(".schedule-participant-group-label").count(), 0);
    assert.deepEqual(await picker.locator(".schedule-participant-group").evaluateAll(groups => groups.map(group => group.dataset.role)), ["student", "teacher"]);
    assert.ok((await balanceButton.boundingBox()).width >= 160, "Balance button has a wider touch target");
    assert.ok(await balanceButton.evaluate(el => {
      const probe = document.createElement("span");
      probe.style.backgroundColor = "var(--menu-bg)";
      probe.style.color = "var(--menu-text)";
      probe.style.borderColor = "var(--menu-border)";
      el.parentElement.append(probe);
      const actual = getComputedStyle(el), expected = getComputedStyle(probe);
      const matches = el.classList.contains("ui-action-button") &&
        actual.backgroundColor === expected.backgroundColor && actual.color === expected.color &&
        actual.borderTopColor === expected.borderTopColor;
      probe.remove();
      return matches;
    }), "balance action uses the same menu tokens as structure");

    const studentRow = picker.getByRole("button", { name: "Тестовый ученик", exact: true });
    const teacherRow = picker.getByRole("button", { name: "Тестовый учитель", exact: true });
    const rowColor = row => row.evaluate(el => getComputedStyle(el).color);
    const rowBackground = row => row.evaluate(el => getComputedStyle(el).backgroundColor);
    assert.notEqual(await rowColor(studentRow), await rowColor(teacherRow), "Role-specific name colors");
    await search.fill("учитель");
    assert.equal(await picker.getByRole("button").count(), 1);
    await teacherRow.click();
    assert.ok(await balanceButton.isDisabled());
    await search.fill("");
    assert.equal(await teacherRow.getAttribute("aria-pressed"), "true");
    await admin.waitForTimeout(220);
    const teacherSelected = await rowBackground(teacherRow);
    await studentRow.click();
    await admin.mouse.move(0, 0);
    await admin.waitForTimeout(220);
    assert.equal(await studentRow.getAttribute("aria-pressed"), "true");
    assert.equal(await teacherRow.getAttribute("aria-pressed"), "false");
    assert.notEqual(await rowBackground(studentRow), teacherSelected, "Selected rows retain role colors");
    assert.notEqual(await rowBackground(studentRow), await rowBackground(teacherRow), "Selected row is highlighted");
    const retry = admin.getByRole("button", { name: "Повторить загрузку" });
    await retry.waitFor();
    assert.ok(await balanceButton.isDisabled());
    rejectLoad = false;
    await retry.click();
    await retry.waitFor({ state: "hidden" });
    const adminStudentPalette = await checkCounterPalette(admin);
    // The full day remains scrollable, but the default viewport is 10:00–24:00.
    async function checkDefaultCalendarHours(page) {
      await page.waitForFunction(() => {
        const region = document.querySelector(".schedule-calendar-scroll");
        if (!region) return false;
        const hour = region.querySelector(".schedule-calendar-time");
        if (!hour) return false;
        const hourHeight = hour.getBoundingClientRect().height;
        return Math.abs(region.scrollTop - 10 * hourHeight) < 1 &&
          Math.abs(region.clientHeight - 14 * hourHeight) <= 1 &&
          region.scrollHeight - region.scrollTop - region.clientHeight <= 1;
      });
      const region = page.locator(".schedule-calendar-scroll");
      assert.equal(await region.locator(".schedule-calendar-time").count(), 24);
      assert.ok(await region.evaluate(el => {
        const divider = getComputedStyle(el.closest(".ui-disclosure-content"), "::after");
        const weekends = el.querySelectorAll(".schedule-calendar-day-track.is-weekend");
        return divider.height === "1px" && divider.backgroundColor !== "rgba(0, 0, 0, 0)" &&
          weekends.length > 0 && Array.from(weekends).every(day =>
            getComputedStyle(day).backgroundColor === "rgba(0, 0, 0, 0)" &&
            getComputedStyle(day, "::before").backgroundImage.includes("repeating-linear-gradient"));
      }), "Weekend tint shares the grid layer below the continuous divider");
      assert.ok(await region.evaluate(el => {
        const times = el.querySelector(".schedule-calendar-time-track");
        const day = el.querySelector(".schedule-calendar-day-track");
        const timeStyle = getComputedStyle(times);
        const dayStyle = getComputedStyle(day, "::before");
        const start = day.getBoundingClientRect().top;
        const height = times.firstElementChild.getBoundingClientRect().height;
        const header = el.querySelector(".schedule-calendar-day");
        const floating = node => {
          const label = getComputedStyle(node.querySelector("span"));
          return getComputedStyle(node).backgroundColor === "rgba(0, 0, 0, 0)" &&
            parseFloat(label.borderRadius) >= 20 && label.backgroundColor !== "rgba(0, 0, 0, 0)";
        };
        return timeStyle.backgroundImage === "none" && dayStyle.backgroundImage !== "none" &&
          timeStyle.pointerEvents === "none" && getComputedStyle(header).pointerEvents === "none" &&
          floating(header) && floating(times) &&
          Array.from(times.querySelectorAll(".schedule-calendar-time")).every((hour, index) =>
            Math.abs(hour.getBoundingClientRect().top - start - index * height) < 0.5 &&
            getComputedStyle(hour).borderBottomWidth === "0px");
      }), "Floating time and date labels preserve hour alignment and allow pointer input through");
      assert.ok(await region.evaluate(el => {
        const calendar = el.querySelector(".schedule-calendar");
        const day = el.querySelector(".schedule-calendar-day-track");
        const header = el.querySelector(".schedule-calendar-day");
        const times = el.querySelector(".schedule-calendar-time-track");
        const layer = node => Number(getComputedStyle(node).zIndex);
        // Test the actual slot stacking rules even when the selected participant has no bookings.
        const slot = document.createElement("button");
        slot.className = "schedule-free-time-block";
        const cursor = document.createElement("div");
        cursor.className = "schedule-cursor-time-indicator";
        const pill = document.createElement("span");
        pill.textContent = "10:00";
        cursor.append(pill);
        day.append(slot, cursor);
        try {
          const top = el.getBoundingClientRect().top + el.clientTop;
          for (const edge of [0, el.clientHeight - 1]) {
            cursor.style.setProperty("--cursor-position", (el.scrollTop + edge) + "px");
            const box = pill.getBoundingClientRect();
            if (box.top < top || box.bottom > top + el.clientHeight) return false;
          }
          const slotLayer = layer(slot);
          slot.classList.add("is-dragging");
          return getComputedStyle(calendar).isolation === "isolate" &&
            getComputedStyle(day).isolation === "auto" &&
            getComputedStyle(day).zIndex === "auto" &&
            slotLayer < layer(slot) &&
            layer(slot) < layer(header) && layer(header) < layer(times) && layer(times) < layer(cursor);
        } finally {
          slot.remove();
          cursor.remove();
        }
      }), "Cursor time stays above dates and inside both viewport edges");
      await region.evaluate(el => { el.scrollTop = 0; });
      const checkAlignment = hour => region.evaluate((el, hour) => {
        const center = node => {
          const rect = node.getBoundingClientRect();
          return rect.top + rect.height / 2;
        };
        const time = el.querySelectorAll(".schedule-calendar-time > span")[hour];
        const date = el.querySelector(".schedule-calendar-day > span");
        return Math.abs(center(time) - center(date)) < 1 &&
          Math.abs(time.parentElement.getBoundingClientRect().top - el.getBoundingClientRect().top - el.clientTop) < 1;
      }, hour);
      assert.ok(await checkAlignment(0), "Midnight shares the date row");
      await page.getByRole("button", { name: "Вернуться к текущей дате" }).click();
      await page.waitForFunction(() => Math.abs(document.querySelector(".schedule-calendar-scroll").scrollTop - 10 * document.querySelector(".schedule-calendar-time").getBoundingClientRect().height) < 1);
      assert.ok(await checkAlignment(10), "Reset aligns 10:00 with dates");
    }
    await checkDefaultCalendarHours(admin);
    await admin.setViewportSize({ width: 390, height: 900 });
    await checkDefaultCalendarHours(admin);
    await admin.setViewportSize({ width: 414, height: 812 });
    await checkDefaultCalendarHours(admin);
    await admin.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await admin.waitForFunction(() => {
      const region = document.querySelector(".schedule-calendar-scroll");
      const today = region.querySelector(".schedule-calendar-day.is-today > span");
      const rect = today.getBoundingClientRect();
      const top = document.querySelector(".sidebar").getBoundingClientRect().bottom;
      const times = region.querySelector(".schedule-calendar-time-track").getBoundingClientRect();
      const column = today.parentElement.getBoundingClientRect();
      return rect.top >= top && rect.bottom <= innerHeight && getComputedStyle(today).boxShadow === "none" &&
        Math.abs(column.left - times.right) < 1;
    });
    await admin.evaluate(() => window.scrollTo(0, 0));
    await admin.setViewportSize({ width: 1280, height: 900 });
    const statisticsTitle = admin.getByRole("heading", { name: "Тестовый ученик" });
    await statisticsTitle.waitFor();
    assert.equal(await statisticsTitle.evaluate(el => getComputedStyle(el).textAlign), "center");
    assert.equal(await statisticsTitle.evaluate(el => getComputedStyle(el).fontSize), "18px");
    await balanceButton.click();
    const popover = admin.locator("#schedule-balance-popover");
    const apply = popover.getByRole("button", { name: "Применить", exact: true });
    const plus = popover.getByRole("button", { name: "Добавить 50 минут" });
    const minus = popover.getByRole("button", { name: "Снять 50 минут" });
    assert.equal(await popover.locator(".schedule-balance-minutes strong").textContent(), "0");
    const lessonCount = popover.locator(".schedule-balance-lessons strong");
    const lessonLabel = popover.locator(".schedule-balance-lessons > span");
    assert.equal(await lessonCount.textContent(), "0");
    assert.equal(await lessonLabel.textContent(), "уроков");
    await popover.getByRole("heading", { name: "Изменить баланс", exact: true }).waitFor();
    assert.equal(await popover.locator("#schedule-balance-name").textContent(), "Тестовый ученик");
    assert.equal(await popover.getAttribute("aria-labelledby"), "schedule-balance-title schedule-balance-name");
    assert.ok(await apply.isDisabled());
    assert.ok(await minus.isDisabled());
    await checkLayout(admin);
    const columnCounts = new Set();
    for (const width of [320, 390, 540, 768, 1280, 1800]) {
      await admin.setViewportSize({ width, height: 900 });
      await admin.waitForTimeout(150);
      const layout = await admin.locator(".schedule-participant-body").evaluate(body => {
        const panel = body.querySelector(".schedule-balance-popover");
        const list = body.querySelector(".schedule-participant-results");
        const toolbar = body.parentElement.querySelector(".schedule-participant-toolbar");
        const rect = panel.getBoundingClientRect();
        const parentRect = body.getBoundingClientRect();
        const toolbarRect = toolbar.getBoundingClientRect();
        const grid = document.querySelector(".schedule-participant-counters--student");
        const columns = getComputedStyle(grid).gridTemplateColumns.split(" ").length;
        const order = Array.from(grid.children).map(el => {
          const { top, left } = el.getBoundingClientRect();
          return { key: el.dataset.counter, top, left };
        }).sort((a, b) => a.top - b.top || a.left - b.left).map(el => el.key);
        return { columns, order, position: getComputedStyle(panel).position,
          listVisibility: getComputedStyle(list).visibility,
          panelWidth: rect.width, bodyWidth: parentRect.width,
          leftGap: rect.left - parentRect.left, rightGap: parentRect.right - rect.right,
          topGap: rect.top - parentRect.top, bottomGap: parentRect.bottom - rect.bottom,
          listBottomGap: parentRect.bottom - list.getBoundingClientRect().bottom,
          belowToolbar: rect.top >= toolbarRect.bottom,
          titleSingleLine: body.querySelector("#schedule-balance-title").getBoundingClientRect().height <= 21,
          nameSeparate: body.querySelector("#schedule-balance-name").getBoundingClientRect().top >= body.querySelector("#schedule-balance-title").getBoundingClientRect().bottom };
      });
      columnCounts.add(layout.columns);
      const expectedOrder = ["remaining", "active", "available", "past", "open"];
      assert.deepEqual(layout.order, expectedOrder, `Statistic order at ${width}px`);
      assert.ok(layout.belowToolbar && Math.abs(layout.topGap) < 1 && Math.abs(layout.rightGap) < 1 && Math.abs(layout.bottomGap) < 1 && Math.abs(layout.listBottomGap) < 1);
      assert.ok(layout.titleSingleLine && layout.nameSeparate);
      if (width <= 640) {
        assert.equal(layout.position, "static");
        assert.equal(layout.listVisibility, "hidden");
        assert.ok(Math.abs(layout.panelWidth - layout.bodyWidth) < 1 && Math.abs(layout.leftGap) < 1);
      } else {
        assert.equal(layout.position, "static");
        assert.equal(layout.listVisibility, "visible");
        assert.ok(layout.panelWidth <= 340);
      }
    }
    assert.deepEqual([...columnCounts].sort(), [2, 4], "All responsive statistic layouts exercised");
    // Sample the layout before paint, not just the final settled scrollLeft.
    const resizeGrid = admin.locator(".schedule-calendar-scroll");
    await resizeGrid.evaluate(region => {
      const day = region.querySelector("[data-calendar-date]");
      const anchor = region.scrollLeft / day.getBoundingClientRect().width;
      window.resizeErrors = [];
      window.dayObserver = new ResizeObserver(() => {
        window.resizeErrors.push(Math.abs(region.scrollLeft - anchor * day.getBoundingClientRect().width));
      });
      window.dayObserver.observe(day);
    });
    for (const width of [820, 810, 800, 810, 820]) {
      await admin.setViewportSize({ width, height: 900 });
      await admin.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    }
    const anchorErrors = await admin.evaluate(() => {
      window.dayObserver.disconnect();
      return window.resizeErrors;
    });
    assert.ok(anchorErrors.length >= 5 && anchorErrors.every(error => error < 2), "Resize preserves the date before paint: " + anchorErrors);
    for (const width of [768, 390]) {
      await admin.setViewportSize({ width, height: 900 });
      const calendar = admin.locator(".schedule-calendar-scroll");
      await admin.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const before = await calendar.evaluate(el => {
        el.scrollTop = 315;
        return [el.clientHeight, el.scrollTop, el.scrollLeft];
      });
      await admin.getByRole("button", { name: "Свернуть календарь" }).click();
      await admin.waitForFunction(() => {
        const panel = document.querySelector(".schedule-calendar-frame > .ui-disclosure-panel");
        return panel.inert && panel.getBoundingClientRect().height === 0;
      });
      assert.deepEqual(await calendar.evaluate(el => [el.clientHeight, el.scrollTop, el.scrollLeft]), before);
      await popover.waitFor({ state: "hidden" });
      const list = admin.locator(".schedule-participant-results");
      await list.waitFor({ state: "visible" });
      assert.ok((await list.boundingBox()).height > 40, "Participant list restores after calendar collapse");
      await admin.getByRole("button", { name: "Развернуть календарь" }).click();
      await admin.waitForFunction(() => {
        const panel = document.querySelector(".schedule-calendar-frame > .ui-disclosure-panel");
        return !panel.inert && panel.clientHeight === panel.querySelector(".schedule-calendar-scroll").offsetHeight;
      });
      assert.deepEqual(await calendar.evaluate(el => [el.clientHeight, el.scrollTop, el.scrollLeft]), before);
      await balanceButton.click();
      await popover.waitFor({ state: "visible" });
    }
    await admin.setViewportSize({ width: 390, height: 800 });
    await plus.click();
    assert.equal(await lessonCount.textContent(), "+1");
    await minus.click();
    assert.equal(await lessonCount.textContent(), "0");
    await admin.setViewportSize({ width: 1280, height: 900 });
    const forms = { 1: "урок", 2: "урока", 4: "урока", 5: "уроков", 11: "уроков", 14: "уроков", 21: "урок", 22: "урока", 25: "уроков" };
    for (let count = 1; count <= 25; count++) {
      await plus.click();
      if (forms[count]) {
        assert.equal(await lessonCount.textContent(), "+" + count);
        assert.equal(await lessonLabel.textContent(), forms[count]);
      }
    }
    await popover.getByRole("heading", { name: "Начислить уроки" }).waitFor();
    await checkLayout(admin);
    for (let count = 25; count > 2; count--) await minus.click();
    assert.equal(await popover.locator(".schedule-balance-minutes strong").textContent(), "+100");
    assert.ok(await apply.evaluate(button => button.classList.contains("success")));
    await apply.click();
    await popover.waitFor({ state: "hidden" });
    assert.equal(credits, 2);
    await balanceButton.click();
    await minus.click();
    assert.equal(await popover.locator(".schedule-balance-minutes strong").textContent(), "−50");
    assert.equal(await lessonCount.textContent(), "−1");
    assert.equal(await lessonLabel.textContent(), "урок");
    await popover.getByRole("heading", { name: "Списать уроки" }).waitFor();
    assert.ok(await apply.evaluate(button => button.classList.contains("danger")));
    await plus.click();
    await popover.getByRole("heading", { name: "Изменить баланс" }).waitFor();
    assert.equal(await lessonLabel.textContent(), "уроков");
    assert.ok(await apply.isDisabled());
    await minus.click();
    await apply.click();
    await popover.waitFor({ state: "hidden" });
    assert.equal(credits, 1);
    assert.equal(await admin.getByRole("button", { name: "Открыть слот", exact: true }).count(), 0);
    await picker.getByRole("button", { name: "Тестовый учитель", exact: true }).click();
    assert.ok(await balanceButton.isDisabled());
    await admin.getByRole("heading", { name: "Тестовый учитель", exact: true }).waitFor();
    const adminTeacherPalette = await checkCounterPalette(admin);
    await admin.setViewportSize({ width: 375, height: 812 });
    const openDetails = admin.getByRole("button", { name: "Свободные слоты: подробности" });
    await openDetails.click();
    const availableTimes = admin.locator(".schedule-open-slots time");
    await availableTimes.first().waitFor({ timeout: 3000 });
    assert.deepEqual(await availableTimes.evaluateAll(items => items.map(item => Date.parse(item.dateTime))),
      futureSlots.map(slot => Date.parse(slot.starts_at)));
    assert.equal(await admin.locator(".schedule-open-slot-day").count(), 2);
    assert.deepEqual(await admin.locator(".schedule-open-slot-day").evaluateAll(days => days.map(day => day.querySelectorAll("button").length)), [4, 1]);
    assert.ok(await admin.locator(".schedule-open-slot-day").evaluateAll(days => days.every(day => {
      const date = day.querySelector("h3").getBoundingClientRect();
      const slots = day.querySelector("ul").getBoundingClientRect();
      return date.right < slots.left && Math.abs(date.top - slots.top) < 6 &&
        day.querySelector("h3").textContent.match(/^[А-Яа-я]{2} \d{1,2}$/) &&
        [...day.querySelectorAll("button")].every(button => button.getBoundingClientRect().right <= slots.right + 1);
    })), "Short date pills stay on the left of the compact slot rows");
    assert.equal(await admin.locator(".schedule-open-slot-month").count(), 1);
    await admin.locator(".schedule-open-slot").first().click();
    const chooseFromSummary = admin.getByRole("dialog", { name: "Свободный слот" });
    const studentSearch = chooseFromSummary.getByRole("searchbox", { name: "Поиск ученика по имени" });
    const studentOptions = chooseFromSummary.locator(".schedule-participant-option");
    const bookStudent = chooseFromSummary.getByRole("button", { name: "Записать ученика" });
    await studentSearch.waitFor();
    assert.equal(await studentSearch.inputValue(), "");
    assert.equal(await studentOptions.count(), 5, "Only eligible students appear");
    const listHeight = (await chooseFromSummary.locator(".schedule-participant-results").boundingBox()).height;
    const searchRequests = [];
    const trackSearchRequest = request => {
      if (new URL(request.url()).pathname === "/api/schedule") searchRequests.push(request.url());
    };
    admin.on("request", trackSearchRequest);
    await studentSearch.fill("ДРУГОЙ семен");
    assert.equal(await studentOptions.count(), 1);
    await studentOptions.first().click();
    assert.equal(await studentOptions.first().getAttribute("aria-pressed"), "true");
    assert.ok(await bookStudent.isEnabled());
    await studentSearch.fill("несуществующее имя");
    assert.ok(await bookStudent.isDisabled(), "Changing the query clears the selected student");
    await chooseFromSummary.getByRole("status").filter({ hasText: "Ничего не найдено." }).waitFor();
    assert.equal((await chooseFromSummary.locator(".schedule-participant-results").boundingBox()).height, listHeight);
    await studentSearch.fill("  уЧеНик ТЕСТ  ");
    assert.equal(await studentOptions.count(), 1);
    await studentSearch.press("Tab");
    await admin.keyboard.press("Space");
    assert.equal(await studentOptions.first().getAttribute("aria-pressed"), "true");
    admin.off("request", trackSearchRequest);
    assert.deepEqual(searchRequests, [], "Searching uses the already loaded queue");
    assert.equal(await chooseFromSummary.locator(".schedule-slot-selection").textContent(), "Тестовый ученик");
    assert.equal(await chooseFromSummary.getByRole("button", { name: "Закрыть слот" }).count(), 0);
    const attempts = [];
    let releaseBooking;
    const pendingBooking = new Promise(resolve => { releaseBooking = resolve; });
    await admin.route("**/api/schedule/slots/future-0", async route => {
      attempts.push(route.request().postDataJSON());
      if (attempts.length === 1) {
        await pendingBooking;
        return route.fulfill({ status: 503, json: { detail: "Запись временно недоступна" } });
      }
      return route.fulfill({ json: { ok: true } });
    });
    const submitted = admin.waitForRequest("**/api/schedule/slots/future-0", { timeout: 5000 });
    await bookStudent.evaluate(button => { button.click(); button.click(); });
    await submitted;
    await admin.keyboard.press("Escape");
    assert.ok(await chooseFromSummary.isVisible());
    assert.ok(await bookStudent.isDisabled());
    assert.equal(await admin.getByRole("alertdialog").count(), 0);
    const afterFailure = admin.waitForResponse("**/api/schedule?**");
    releaseBooking();
    await chooseFromSummary.getByRole("alert").waitFor();
    await afterFailure;
    assert.deepEqual(attempts, [{ action: "book", revision: 1, student_id: 12 }]);
    assert.equal(await studentSearch.inputValue(), "  уЧеНик ТЕСТ  ");
    assert.equal(await studentOptions.first().getAttribute("aria-pressed"), "true");
    const afterRetry = admin.waitForResponse("**/api/schedule?**");
    await bookStudent.click();
    await chooseFromSummary.waitFor({ state: "hidden" });
    await afterRetry;
    assert.deepEqual(attempts, [attempts[0], attempts[0]]);
    assert.match(await admin.locator(".schedule-move-receipt").textContent(), /Запись на урок подтверждена/);
    const details = admin.locator('[data-counter="queue"] .schedule-counter-trigger');
    await details.click();
    await admin.locator(".schedule-counter-popover:popover-open").waitFor();
    await details.click();
    await admin.locator(".schedule-counter-popover:popover-open").waitFor({ state: "hidden" });
    const reopens = [];
    const countFetches = request => {
      if (new URL(request.url()).pathname === "/api/schedule") reopens.push(request.url());
    };
    admin.on("request", countFetches);
    const teacherButton = picker.getByRole("button", { name: "Тестовый учитель", exact: true });
    const labels = await admin.locator(".schedule-counter dt").allTextContents();
    for (let cycle = 0; cycle < 2; cycle++) {
      await teacherButton.click();
      assert.equal(await teacherButton.getAttribute("aria-pressed"), "false");
      assert.deepEqual(await admin.locator(".schedule-counter dt").allTextContents(), labels);
      await teacherButton.click();
      assert.equal(await teacherButton.getAttribute("aria-pressed"), "true");
      assert.equal(await admin.locator('[data-counter="past"] dd').textContent(), "3");
    }
    admin.off("request", countFetches);
    assert.deepEqual(reopens, [], "Reopening a loaded participant reuses the live snapshot");
    const pastDetails = admin.getByRole("button", { name: "Проведённые уроки: подробности" });
    await pastDetails.click();
    const pastPanel = admin.locator('[data-counter="past"] .schedule-counter-popover:popover-open');
    await pastPanel.waitFor();
    assert.deepEqual(await pastPanel.locator("td").allTextContents(), ["Александрова Екатерина", "3"]);
    const assertNamesFit = panel => panel.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const columns = [0, 0];
      const singleLine = [...el.querySelectorAll("th, td")].every(cell => {
        const range = document.createRange();
        range.selectNodeContents(cell);
        columns[cell.cellIndex] = Math.max(columns[cell.cellIndex], range.getBoundingClientRect().width);
        return range.getClientRects().length === 1;
      });
      const needed = Math.max(220, el.previousElementSibling.getBoundingClientRect().width, columns[0] + columns[1] + 42);
      return rect.left >= 7 && rect.right <= innerWidth - 7 && rect.width <= needed + 1 &&
        el.scrollWidth <= el.clientWidth + 1 && singleLine;
    });
    assert.ok(await assertNamesFit(pastPanel), "Full names and counts fit without wrapping or horizontal scrolling");
    await pastDetails.click();
    await pastPanel.waitFor({ state: "hidden" });
    for (const width of [320, 390, 1280]) {
      await admin.setViewportSize({ width, height: 812 });
      const activeDetails = admin.getByRole("button", { name: "Активные записи: подробности" });
      await activeDetails.click();
      const activePanel = admin.locator('[data-counter="active"] .schedule-counter-names-popover:popover-open');
      await activePanel.waitFor();
      assert.ok(await assertNamesFit(activePanel), "Full names fit at " + width + "px");
      await admin.keyboard.press("Escape");
      await activePanel.waitFor({ state: "hidden" });
    }
    await admin.setViewportSize({ width: 375, height: 812 });
    const filterButton = admin.locator(".schedule-calendar-filter");
    await filterButton.click();
    const filterInput = admin.getByRole("searchbox", { name: "Поиск ученика" });
    await filterInput.waitFor();
    assert.equal(await filterInput.evaluate(el => document.activeElement === el), false);
    await filterButton.click();
    await filterInput.waitFor({ state: "hidden" });
    {
      const grid = admin.locator(".schedule-calendar-scroll");
      await grid.evaluate(el => { el.scrollIntoView({block:"start"}); el.scrollTop = 240; });
      await admin.waitForTimeout(250);
      const client = await admin.context().newCDPSession(admin);
      await client.send("Emulation.setTouchEmulationEnabled", {enabled:true, maxTouchPoints:2});
      assert.ok(await grid.evaluate(el => [...el.querySelectorAll("[data-calendar-date]")]
        .every(track => getComputedStyle(track).contentVisibility === "visible")),
        "offscreen grid columns remain paintable on touch devices");
      const origin = await grid.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return { x:Math.round(rect.left + rect.width * 0.58), y:Math.round(Math.max(rect.top, 160) + 140) };
      });
      const readAnchor = () => grid.evaluate((el, point) => {
        const times = el.querySelector(".schedule-calendar-time-track").getBoundingClientRect();
        const width = el.querySelector("[data-calendar-date]").getBoundingClientRect().width;
        return {day:(el.scrollLeft + point.x - times.right) / width, time:(point.y - times.top) / times.height,
          width, height:times.height, pageScale:visualViewport.scale};
      }, origin);
      const pinch = async (from, to) => {
        for (let step = 0; step <= 6; step++) {
          const radius = from + (to - from) * step / 6;
          await client.send("Input.dispatchTouchEvent", { type:step ? "touchMove" : "touchStart",
            touchPoints:[-1,1].map((sign,id) => ({id, x:origin.x + sign * radius, y:origin.y})) });
        }
        await client.send("Input.dispatchTouchEvent", {type:"touchEnd",touchPoints:[]});
        await admin.waitForTimeout(180);
      };
      const beforeZoom = await readAnchor();
      for (const modifier of ["ctrlKey", "metaKey"]) {
        await grid.dispatchEvent("wheel", { [modifier]: true, deltaY: -100, clientX: origin.x, clientY: origin.y });
        await admin.waitForFunction(width => document.querySelector("[data-calendar-date]").getBoundingClientRect().width > width, beforeZoom.width);
        const zoomed = await readAnchor();
        assert.ok(zoomed.width > beforeZoom.width && zoomed.height > beforeZoom.height);
        assert.ok(Math.abs(zoomed.day - beforeZoom.day) < 0.02);
        await grid.dispatchEvent("wheel", { [modifier]: true, deltaY: 100, clientX: origin.x, clientY: origin.y });
        await admin.waitForFunction(width => Math.abs(document.querySelector("[data-calendar-date]").getBoundingClientRect().width - width) < 1, beforeZoom.width);
      }
      // High-frequency trackpad events in one frame accumulate without losing
      // their zoom distance, and preserve the date/time under the pointer.
      const burst = delta => grid.evaluate(async (el, { point, delta }) => {
        for (let i = 0; i < 24; i++) el.dispatchEvent(new WheelEvent("wheel", {
          ctrlKey:true, deltaY:delta, clientX:point.x, clientY:point.y, cancelable:true, bubbles:true,
        }));
        await new Promise(resolve => setTimeout(resolve, 180));
      }, { point:origin, delta });
      await burst(-5);
      const burstZoom = await readAnchor();
      assert.ok(Math.abs(burstZoom.width / beforeZoom.width - Math.exp(.0912)) < .02);
      assert.ok(Math.abs(burstZoom.day - beforeZoom.day) < .02);
      assert.ok(Math.abs(burstZoom.time - beforeZoom.time) < .002);
      await burst(5);
      assert.ok(Math.abs((await readAnchor()).width - beforeZoom.width) < 1);
      await pinch(55, 100);
      const enlarged = await readAnchor();
      const expectedZoom = (100 / 55) ** 0.38;
      assert.ok(Math.abs(enlarged.width / beforeZoom.width - expectedZoom) < 0.02);
      assert.ok(Math.abs(enlarged.height / beforeZoom.height - expectedZoom) < 0.02);
      // Reversing the gesture must undo it, including the final touch sample.
      await pinch(100, 55);
      const restored = await readAnchor();
      assert.ok(Math.abs(restored.width - beforeZoom.width) < 1);
      assert.ok(Math.abs(restored.height - beforeZoom.height) < 1);
      await pinch(55, 100);
      await pinch(115, 50);
      const reduced = await readAnchor();
      assert.ok(reduced.width < beforeZoom.width && reduced.height < beforeZoom.height);
      for (const point of [enlarged, restored, reduced]) {
        assert.ok(Math.abs(point.day - beforeZoom.day) < 0.02);
        assert.ok(Math.abs(point.time - beforeZoom.time) < 0.002);
        assert.equal(point.pageScale, beforeZoom.pageScale);
      }
      await client.send("Emulation.setTouchEmulationEnabled", {enabled:false});
      await client.detach();
      await admin.locator(".schedule-calendar-nav-return").click();
      await admin.waitForFunction(() => document.querySelector(".schedule-calendar-scroll").scrollTop === 480);
    }
    const teacherColumnCounts = new Set();
    for (const width of [320, 375, 390, 540, 768, 1280, 1500, 1800, 2100]) {
      await admin.setViewportSize({ width, height: 900 });
      await admin.waitForTimeout(150);
      assert.equal(await admin.locator(".schedule-calendar-frame").count(), 1);
      const layout = await admin.locator(".schedule-participant-counters--teacher").evaluate(grid => ({
        columns: getComputedStyle(grid).gridTemplateColumns.split(" ").length,
        order: Array.from(grid.children).map(el => {
          const { top, left } = el.getBoundingClientRect();
          return { key: el.dataset.counter, top, left };
        }).sort((a, b) => a.top - b.top || a.left - b.left).map(el => el.key),
      }));
      teacherColumnCounts.add(layout.columns);
      if (width === 375 || width === 390) assert.equal(layout.columns, 2);
      const expectedOrder = ["open", "active", "queue", "past"];
      assert.deepEqual(layout.order, expectedOrder, `Teacher statistic order at ${width}px`);
      assert.deepEqual(await admin.locator(".schedule-participant-counters--teacher dt").allTextContents(),
        ["Свободные слоты", "В очереди", "Активные записи", "Проведённые уроки"]);
      assert.ok(await admin.locator(".schedule-counter").evaluateAll(counters => counters.every(counter => {
        const label = counter.querySelector("dt");
        const count = counter.querySelector("dd");
        const pill = counter.getBoundingClientRect();
        const text = label.getBoundingClientRect();
        const badge = count.getBoundingClientRect();
        return text.right <= badge.left && Math.abs(text.left - pill.left - 18) < 1 &&
          Math.abs(pill.right - badge.right - 7) < 1 &&
          Math.abs(badge.top + badge.bottom - pill.top - pill.bottom) < 1;
      })), `Counter alignment at ${width}px`);
    }
    assert.deepEqual([...teacherColumnCounts].sort(), [2, 4], "All responsive teacher statistic layouts exercised");
    const adminCalendar = admin.locator("#schedule-calendar-participants");
    // Resize in both directions across the counter and scroll-container breakpoints.
    await admin.setViewportSize({ width: 1280, height: 600 });
    const calendarPosition = (align = false) => adminCalendar.evaluate((region, align) => {
      const workspace = document.querySelector(".workspace-content");
      const mobile = getComputedStyle(workspace).overflowY === "visible";
      const outer = mobile ? document.scrollingElement : workspace;
      const inset = mobile ? document.querySelector(".sidebar").getBoundingClientRect().bottom
        : workspace.getBoundingClientRect().top;
      const frame = region.closest(".schedule-calendar-frame");
      if (align) {
        outer.scrollTop += frame.getBoundingClientRect().top - inset + 60;
        region.scrollTop = 317;
      }
      return { y: frame.getBoundingClientRect().top - inset, hour: region.scrollTop };
    }, align);
    const anchor = await calendarPosition(true);
    const nextFrame = () => admin.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await nextFrame();
    const widths = [1200, 1050, 1025, 1024, 1023, 900, 830, 820, 640, 540, 410, 390, 320];
    for (const width of [...widths, ...widths.slice().reverse(), 1280]) {
      await admin.setViewportSize({ width, height: 600 });
      await nextFrame();
      const position = await calendarPosition();
      assert.ok(Math.abs(position.y - anchor.y) <= 2, `Calendar shifted at ${width}px: ${position.y} vs ${anchor.y}`);
      assert.equal(position.hour, anchor.hour);
    }
    await admin.locator(".workspace-content").evaluate(el => { el.scrollTop = 0; });
    await checkLayout(admin);
    await studentRow.click();
    await admin.getByRole("heading", { name: "Тестовый ученик", exact: true }).waitFor();
    const valuesBeforeSwitch = await admin.locator(".schedule-counter dd").allTextContents();
    // A failed switch must not strand the previous schedule in a pending state.
    rejectLoad = true;
    await picker.getByRole("button", { name: "Другой ученик", exact: true }).click();
    const stay = admin.getByRole("button", { name: "Остаться на текущем расписании" });
    await stay.waitFor();
    assert.ok(await balanceButton.isDisabled());
    rejectLoad = false;
    await stay.click();
    await stay.waitFor({ state: "hidden" });
    assert.equal(await admin.locator(".schedule-statistics-title").textContent(), "Тестовый ученик");
    assert.deepEqual(await admin.locator(".schedule-counter dd").allTextContents(), valuesBeforeSwitch);
    assert.ok(await balanceButton.isEnabled());
    const switching = admin.waitForRequest(request =>
      new URL(request.url()).searchParams.get("participant_id") === "13");
    await picker.getByRole("button", { name: "Другой ученик", exact: true }).click();
    const request = await switching;
    assert.notEqual(new URL(request.url()).searchParams.get("include_slots"), "false");
    assert.ok(await balanceButton.isDisabled());
    assert.equal(await balanceButton.evaluate(el => getComputedStyle(el).opacity), "1", "Pending balance button retains appearance");
    assert.equal(await admin.locator(".schedule-statistics-title").textContent(), "Тестовый ученик");
    assert.deepEqual(await admin.locator(".schedule-counter dd").allTextContents(), valuesBeforeSwitch);
    assert.equal(await picker.getByRole("button", { name: "Другой ученик", exact: true }).getAttribute("aria-busy"), "true");
    await balanceButton.evaluate(button => button.click());
    assert.equal(await admin.locator(".schedule-balance-popover").count(), 0);
    // Selecting a third participant cancels the pending response for the second.
    await picker.getByRole("button", { name: "Ученик без уроков", exact: true }).click();
    await admin.getByRole("heading", { name: "Ученик без уроков", exact: true }).waitFor();
    assert.deepEqual(await admin.locator(".schedule-counter dd").allTextContents(), ["0", "0", "0", "0", "0"]);
    releaseParticipantLoad();
    await admin.waitForTimeout(150);
    assert.equal(await admin.locator(".schedule-statistics-title").textContent(), "Ученик без уроков");
    assert.deepEqual(await admin.locator(".schedule-counter dd").allTextContents(), ["0", "0", "0", "0", "0"]);
    await picker.getByRole("button", { name: "Другой ученик", exact: true }).click();
    const namedSlot = adminCalendar.getByRole("button", { name: /Александрова Александра.*14:00/ });
    await namedSlot.waitFor();
    assert.equal(await admin.locator(".schedule-statistics-title").textContent(), "Другой ученик");
    assert.deepEqual(await admin.locator(".schedule-counter dd").allTextContents(), ["5", "3", "2", "0", "0"]);
    assert.ok(await balanceButton.isEnabled());
    for (const width of [320, 390, 430, 768, 1280]) {
      await admin.setViewportSize({ width, height: 900 });
      await admin.waitForTimeout(100);
      assert.ok(await namedSlot.evaluate(block => {
        const name = block.querySelector("span");
        const time = block.querySelector("small");
        return block.getBoundingClientRect().width >= 116 &&
          name.scrollHeight <= name.clientHeight + 1 && name.scrollWidth <= name.clientWidth + 1 &&
          time.getBoundingClientRect().bottom <= block.getBoundingClientRect().bottom &&
          getComputedStyle(block).fontFamily.includes("system-ui") &&
          parseFloat(getComputedStyle(name).fontSize) >= 11;
      }), `Full name and time fit at ${width}px`);
    }
    const earlySlot = adminCalendar.getByRole("button", { name: /05:00/ });
    await earlySlot.waitFor();
    await earlySlot.scrollIntoViewIfNeeded();
    assert.ok(await earlySlot.evaluate(block => {
      const region = block.closest(".schedule-calendar-scroll");
      region.scrollIntoView({ block: "start", inline: "nearest" });
      region.scrollTop = 5 * region.querySelector(".schedule-calendar-time").getBoundingClientRect().height + 12;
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
        Math.abs(rect.top - region.getBoundingClientRect().top - region.clientTop) < 1 &&
        block.contains(document.elementFromPoint(x, y));
    }), "Floating dates stay pinned and let taps reach the underlying lesson");
    await balanceButton.click();
    await admin.getByRole("heading", { name: "Изменить баланс" }).waitFor();
    assert.equal(await popover.locator("#schedule-balance-name").textContent(), "Другой ученик");
    await admin.getByRole("dialog").getByRole("button", { name: "Отмена", exact: true }).click();
    await picker.getByRole("button", { name: "Ученик без уроков", exact: true }).click();
    await admin.getByRole("heading", { name: "Ученик без уроков", exact: true }).waitFor();
    await balanceButton.click();
    const emptyPopover = admin.locator("#schedule-balance-popover");
    await emptyPopover.getByRole("heading", { name: "Изменить баланс" }).waitFor();
    assert.equal(await emptyPopover.locator("#schedule-balance-name").textContent(), "Ученик без уроков");
    assert.ok(await emptyPopover.getByRole("button", { name: "Снять 50 минут" }).isDisabled());
    await emptyPopover.getByRole("button", { name: "Добавить 50 минут" }).click();
    assert.ok(await emptyPopover.getByRole("button", { name: "Применить" }).isEnabled());
    await admin.keyboard.press("Escape");
    await emptyPopover.waitFor({ state:"hidden" });
    await picker.getByRole("button", { name: "Тестовый ученик", exact: true }).click();
    await admin.getByRole("heading", { name: "Тестовый ученик", exact: true }).waitFor();
    await adminCalendar.waitFor({ state: "visible" });
    // Re-enter with a selected student and an intentionally slow request.
    // The button must remain mounted, fully visible and non-interactive until
    // the restored student's balance is available.
    await balanceButton.waitFor();
    await admin.getByRole("button", { name: "Доски", exact: true }).click();
    await balanceButton.waitFor({ state: "hidden" });
    let finishRestore;
    const restoreGate = new Promise(resolve => { finishRestore = resolve; });
    const slowRestore = async route => {
      await restoreGate;
      return route.fallback();
    };
    await admin.route("**/api/schedule?**", slowRestore);
    try {
      await admin.getByRole("button", { name: "Расписание", exact: true }).click();
      await balanceButton.waitFor();
      assert.ok(await balanceButton.isDisabled());
      assert.equal(await balanceButton.getAttribute("aria-busy"), "true");
      assert.equal(await balanceButton.evaluate(el => getComputedStyle(el).opacity), "1");
      const originalButton = await balanceButton.elementHandle();
      const bounds = await balanceButton.boundingBox();
      await balanceButton.evaluate(button => button.click());
      assert.equal(await admin.locator(".schedule-balance-popover").count(), 0);
      finishRestore();
      await admin.waitForFunction(() => !document.querySelector(".schedule-balance-anchor > button")?.disabled);
      assert.ok(await balanceButton.isEnabled());
      assert.equal(await balanceButton.evaluate((el, original) => el === original, originalButton), true,
        "Entering the schedule does not replace the balance button after loading");
      assert.equal(await balanceButton.evaluate(el => getComputedStyle(el).opacity), "1");
      assert.equal((await balanceButton.boundingBox()).width, bounds.width);
      await originalButton.dispose();
    } finally {
      finishRestore();
      await admin.unroute("**/api/schedule?**", slowRestore);
    }
    await admin.reload();
    await admin.locator("#schedule-calendar-participants[aria-hidden=false]").waitFor();
    await picker.getByRole("button", { name: "Тестовый ученик", exact: true }).waitFor();
    assert.equal(await admin.locator(".schedule-participant-option[aria-pressed=true]").count(), 1);
    assert.equal(await picker.getByRole("button", { name: "Тестовый ученик", exact: true }).getAttribute("aria-pressed"), "true");
    await admin.goto(`http://127.0.0.1:${port}/`);
    await admin.waitForURL("**/schedule");
    await admin.locator("#schedule-calendar-participants[aria-hidden=false]").waitFor();

    // Test a continuous gesture that begins inside the calendar and crosses
    // either boundary. The remainder must reach the actual outer scroller,
    // up to its available distance (the single calendar is the last block).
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
          remaining: Math.max(0, direction > 0 ? outer.scrollHeight - outer.clientHeight - outer.scrollTop : outer.scrollTop),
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
        await session.send("Emulation.setTouchEmulationEnabled", { enabled: false });
        await session.detach();
      } else {
        await admin.mouse.move(state.x, state.y);
        await admin.mouse.wheel(0, direction * 100);
      }
      await admin.waitForFunction(({ installed, direction, state }) => {
        const region = document.querySelector("#schedule-calendar-participants");
        const outer = installed || innerWidth > 1024
          ? document.querySelector(".workspace-content") : document.scrollingElement;
        return Math.abs(region.scrollTop - (direction > 0 ? state.max : 0)) <= 1 &&
          direction * (outer.scrollTop - state.outer) >= Math.min(55, state.remaining) - 1;
      }, { installed, direction, state }, { timeout: 5000 });
    }
    await admin.emulateMedia({ reducedMotion: "reduce" });
    // With momentum disabled the calendar follows the finger at every width.
    for (const width of [390, 768, 1024]) {
      await admin.setViewportSize({ width, height: 900 });
      await admin.waitForTimeout(150);
      const session = await admin.context().newCDPSession(admin);
      await session.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
      for (const direction of [1, -1]) {
        const point = await adminCalendar.evaluate(region => {
          region.scrollIntoView({ block: "start", inline: "nearest" });
          const track = region.querySelector("[data-calendar-date]");
          region.scrollLeft = track.getBoundingClientRect().width * 14;
          const rect = region.getBoundingClientRect();
          return { x: Math.round(rect.left + rect.width * 0.55), y: Math.round(Math.max(rect.top, 100) + 60),
            left: region.scrollLeft, top: region.scrollTop };
        });
        await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: point.x, y: point.y }] });
        for (let step = 1; step <= 5; step++) {
          await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: point.x - direction * step * 20, y: point.y }] });
        }
        await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await admin.waitForTimeout(150);
        const after = await adminCalendar.evaluate(region => ({ left: region.scrollLeft, top: region.scrollTop }));
        const expected = 100;
        assert.ok(Math.abs((after.left - point.left) * direction - expected) <= 3,
          `Touch swipe at ${width}px moves ${after.left - point.left}px, expected ${direction * expected}px`);
        assert.equal(after.top, point.top, "Horizontal swipes do not scroll the calendar vertically");
      }
      await session.send("Emulation.setTouchEmulationEnabled", { enabled: false });
      await session.detach();
    }
    await admin.setViewportSize({ width: 1440, height: 900 });
    const wheelPoint = await adminCalendar.evaluate(region => {
      region.scrollIntoView({ block: "start", inline: "nearest" });
      region.scrollLeft = region.querySelector("[data-calendar-date]").getBoundingClientRect().width * 14;
      const rect = region.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: Math.max(rect.top, 100) + 60, left: region.scrollLeft };
    });
    await admin.mouse.move(wheelPoint.x, wheelPoint.y);
    await admin.mouse.wheel(100, 0);
    await admin.waitForFunction(left => Math.abs(document.querySelector(".schedule-calendar-scroll").scrollLeft - left - 100) <= 2, wheelPoint.left);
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
    const timezoneTrigger = page => page.getByRole("button", { name: /Часовой пояс/ });
    const chooseZone = async (page, city) => {
      await timezoneTrigger(page).click();
      if (city !== "Автоматически") await page.getByRole("searchbox", { name: "Поиск часового пояса" }).fill(city);
      await page.getByRole("option", { name: new RegExp(`^${city}`) }).click();
    };
    await settings();
    assert.match(await timezoneTrigger(admin).textContent(), /Определён автоматически/);
    const settingsPage = admin.locator(".settings-page");
    await admin.waitForURL("**/settings");
    assert.equal(await admin.getByRole("dialog", { name: "Настройки" }).count(), 0);
    for (const width of [320, 390, 768, 1280]) {
      await admin.setViewportSize({ width, height: 800 });
      await settingsPage.waitFor();
      await admin.waitForTimeout(200);
      const bounds = await settingsPage.boundingBox();
      assert.ok(bounds.width <= width - 16, "Settings keep viewport margins");
      assert.ok(await settingsPage.evaluate(el => el.scrollWidth <= el.clientWidth + 1), "Settings do not overflow horizontally");
      assert.equal(await timezoneTrigger(admin).getAttribute("aria-expanded"), "false");
      await timezoneTrigger(admin).click();
      await admin.getByRole("searchbox", { name: "Поиск часового пояса" }).waitFor();
      assert.ok(await settingsPage.evaluate(el => el.scrollWidth <= el.clientWidth + 1), "Expanded settings fit the viewport");
      assert.ok(await admin.getByRole("searchbox", { name: "Поиск часового пояса" }).evaluate(input =>
        input.closest(".search.workspace-search") && getComputedStyle(input).borderTopWidth === "0px"));
      await timezoneTrigger(admin).click();
    }
    await admin.setViewportSize({ width: 1280, height: 900 });
    const savedTimezone = admin.waitForResponse(response => response.url().endsWith("/api/view-preferences") &&
      response.request().method() === "PATCH" && response.request().postDataJSON().values["value:settings.timezone"] === "Asia/Novosibirsk");
    await chooseZone(admin, "Новосибирск");
    await savedTimezone;
    await admin.reload();
    await settings();
    assert.match(await timezoneTrigger(admin).textContent(), /Новосибирск/);
    await admin.close();
    // A fresh browser context has no local settings and restores the account value from the server.
    const newDevice = await calendar("admin");
    await newDevice.getByRole("button", { name: "Настройки", exact: true }).filter({ visible: true }).click();
    await timezoneTrigger(newDevice).filter({ hasText: "Новосибирск" }).waitFor();
    assert.match(await timezoneTrigger(newDevice).textContent(), /Новосибирск/);
    const savedAuto = newDevice.waitForResponse(response => response.url().endsWith("/api/view-preferences") &&
      response.request().method() === "PATCH" && response.request().postDataJSON().values["value:settings.timezone"] === "auto");
    await chooseZone(newDevice, "Автоматически");
    await savedAuto;
    await newDevice.reload();
    await newDevice.getByRole("button", { name: "Настройки", exact: true }).filter({ visible: true }).click();
    assert.match(await timezoneTrigger(newDevice).textContent(), /Определён автоматически/);
    await newDevice.close();

    const student = await calendar("student");
    assert.equal(await student.getByRole("button", { name: /Свободное,.*12:00/ }).count(), 0);
    const teacher = await calendar("teacher");
    await checkPersonalCounters(student, "student", adminStudentPalette);
    await checkPersonalCounters(teacher, "teacher", adminTeacherPalette);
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
    const freeSlot = teacher.getByRole("dialog", { name: "Свободный слот" });
    assert.ok(await freeSlot.getByRole("button", { name: "Записать ученика" }).isDisabled());
    assert.ok(await freeSlot.getByRole("button", { name: "Закрыть слот" }).isEnabled());
    assert.equal(await teacher.getByRole("alertdialog").count(), 0);
    assert.equal(await freeSlot.getByRole("button", { name: "Перенести слот" }).count(), 0);
    assert.equal(await freeSlot.locator(".schedule-lesson-range").textContent(), "12:00 – 12:50");
    assert.equal(await freeSlot.locator(".schedule-lesson-duration").textContent(), "50 мин");
    await teacher.setViewportSize({ width: 320, height: 800 });
    assert.ok(await freeSlot.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await freeSlot.getByRole("button", { name: "Закрыть", exact: true }).click();
    await freeSlot.waitFor({ state: "hidden" });

    await student.getByRole("button", { name: /Свободное,.*12:00/ }).waitFor({ timeout: 5000 });
    assert.equal(await student.getByRole("button", { name: "Открыть слот", exact: true }).count(), 0);
    await student.getByRole("button", { name: /Свободное,.*12:00/ }).click();
    await checkLayout(student);
    await student.setViewportSize({ width: 390, height: 844 });
    await student.getByRole("alertdialog").getByRole("button", { name: "Закрыть", exact: true }).click();
    assert.deepEqual(actions, ["grant", "open"]);
    await student.getByRole("button", { name: "Свободные слоты: подробности" }).click();
    await student.locator(".schedule-open-slot").click();
    assert.doesNotMatch(await student.getByRole("alertdialog", { name: "Записаться на урок?" }).textContent(),
      /Будет использовано|На баланс.*верн[её]тся/i);
    await student.getByRole("button", { name: "Записаться", exact: true }).click();
    const teacherBooked = teacher.locator(".schedule-free-time-block.is-booked");
    await teacherBooked.waitFor();
    await checkLessonColor(teacherBooked, "booked");
    await teacherBooked.click();
    const teacherCancel = teacher.getByRole("alertdialog", { name: "Отменить запись и закрыть слот?" });
    await teacherCancel.waitFor();
    assert.equal(await teacherCancel.locator(".modal-actions button").count(), 1);
    assert.doesNotMatch(await teacherCancel.textContent(), /Будет использовано|На баланс.*верн[её]тся/i);
    assert.equal(await teacherCancel.getByRole("button", { name: "Перенести урок", exact: true }).count(), 0);
    await teacherCancel.getByRole("button", { name: "Закрыть", exact: true }).click();
    // A real touch gesture is distinct from a mouse drag: tap to close,
    // swipe to scroll, hold to lift. Moving is never enabled by a quick swipe.
    await teacher.setViewportSize({ width: 390, height: 900 });
    await teacher.emulateMedia({ reducedMotion: "reduce" });
    const touchSession = await teacher.context().newCDPSession(teacher);
    await touchSession.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    const touchAt = async side => {
      await teacherBooked.scrollIntoViewIfNeeded();
      return teacherBooked.evaluate((el, side) => {
        const region = el.closest(".schedule-calendar-scroll");
        const viewport = region.getBoundingClientRect();
        region.scrollLeft += el.getBoundingClientRect().left - viewport.left - 65;
        region.scrollTop += el.getBoundingClientRect().top - viewport.top - 120;
        el.scrollIntoView({ block: "nearest", inline: "nearest" });
        const rect = el.getBoundingClientRect();
        return { x: Math.round(rect.left + rect.width * (side === "left" ? .2 : .8)),
          y: Math.round(rect.top + rect.height / 2), hour: el.parentElement.getBoundingClientRect().height / 24,
          left: region.scrollLeft };
      }, side);
    };
    const touch = (type, point) => touchSession.send("Input.dispatchTouchEvent", {
      type, touchPoints: point ? [{ x: point.x, y: point.y }] : [],
    });
    let point = await touchAt("right");
    await touch("touchStart", point);
    await touch("touchEnd");
    await teacherCancel.waitFor();
    assert.equal(await teacherCancel.locator(".modal-actions button").count(), 1);
    await teacherCancel.getByRole("button", { name: "Закрыть", exact: true }).click();
    point = await touchAt("right");
    await touch("touchStart", point);
    await touch("touchMove", { x: point.x - 25, y: point.y });
    await touch("touchMove", { x: point.x - 65, y: point.y });
    await teacher.waitForTimeout(500);
    assert.equal(await teacher.locator(".schedule-free-time-block.is-dragging").count(), 0);
    await touch("touchEnd");
    await teacher.waitForFunction(left => document.querySelector(".schedule-calendar-scroll").scrollLeft > left + 10, point.left);
    assert.equal(await teacher.getByRole("alertdialog").count(), 0);
    for (const side of ["left", "right"]) {
      point = await touchAt(side);
      await touch("touchStart", point);
      await teacher.waitForTimeout(120);
      assert.equal(await teacher.locator(".schedule-free-time-block.is-dragging").count(), 0);
      await teacher.locator(".schedule-free-time-block.is-touch-dragging").waitFor();
      const tooltip = teacher.locator(".schedule-cursor-time-indicator");
      await tooltip.waitFor();
      assert.equal(await tooltip.evaluate(el => el.classList.contains("is-left")), side === "right");
      assert.equal(await tooltip.textContent(), "12:00");
      if (side === "right") await touch("touchMove", { x: point.x, y: point.y + point.hour });
      await touch("touchEnd");
      if (side === "right") {
        const confirmation = teacher.getByRole("alertdialog", { name: "Перенести урок?" });
        await confirmation.waitFor();
        assert.deepEqual(await confirmation.locator(".schedule-lesson-range").allTextContents(), ["12:00 – 12:50", "13:00 – 13:50"]);
        await confirmation.getByRole("button", { name: "Закрыть", exact: true }).click();
      }
      assert.equal(await teacher.getByRole("alertdialog").count(), 0);
      assert.equal(await teacher.locator(".schedule-free-time-block.is-dragging").count(), 0);
      assert.equal(await teacher.locator(".schedule-cursor-time-indicator").count(), 0);
    }
    await touchSession.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await touchSession.detach();
    await teacher.setViewportSize({ width: 1280, height: 900 });
    await teacherBooked.scrollIntoViewIfNeeded();
    assert.ok(await teacherBooked.evaluate(el => el.classList.contains("is-editable")));
    const dragPoint = await teacherBooked.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2,
        hour: el.parentElement.getBoundingClientRect().height / 24 };
    });
    await teacher.mouse.move(dragPoint.x, dragPoint.y);
    await teacher.mouse.down();
    await teacher.mouse.move(dragPoint.x, dragPoint.y + dragPoint.hour, { steps: 10 });
    await teacher.mouse.up();
    const moveBooking = teacher.getByRole("alertdialog", { name: "Перенести урок?" });
    await moveBooking.waitFor();
    assert.deepEqual(await moveBooking.locator(".schedule-lesson-range").allTextContents(), ["12:00 – 12:50", "13:00 – 13:50"]);
    await moveBooking.getByRole("button", { name: "Перенести", exact: true }).click();
    await moveBooking.waitFor({ state: "hidden" });
    await teacher.close();
    const studentBooked = student.getByRole("button", { name: /Вы записаны,.*13:00/ });
    await studentBooked.waitFor();
    assert.equal(await studentBooked.evaluate(el => el.classList.contains("is-editable")), false);
    await studentBooked.click();
    const studentCancel = student.getByRole("dialog", { name: "Мой урок" });
    await studentCancel.waitFor();
    assert.doesNotMatch(await studentCancel.textContent(), /Будет использовано|На баланс.*верн[её]тся/i);
    assert.equal(await studentCancel.getByRole("combobox").count(), 0);
    assert.equal(await studentCancel.getByRole("button", { name: "Перенести", exact: true }).count(), 0);
    await studentCancel.getByText("У преподавателя пока нет свободных слотов для переноса.").waitFor();
    await student.setViewportSize({ width: 320, height: 800 });
    const cancelBooking = studentCancel.getByRole("button", { name: "Отменить запись", exact: true });
    assert.ok(await cancelBooking.evaluate(button => button.scrollWidth <= button.clientWidth + 1));
    await cancelBooking.click();
    assert.match(await student.locator(".schedule-move-receipt").textContent(), /Запись отменена/);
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
        const track = tracks[Math.floor(region.scrollLeft / width)];
        window.rebaseAnchor = track;
        return { date: track.dataset.calendarDate, left: track.getBoundingClientRect().left };
      }, direction);
      await student.waitForFunction(
        (initial) => document.querySelector("[data-calendar-date]")?.dataset.calendarDate !== initial,
        first,
      );
      await student.waitForFunction((wanted) => {
        const region = document.querySelector(".schedule-calendar-scroll");
        const tracks = [...region.querySelectorAll("[data-calendar-date]")];
        const width = tracks[0].getBoundingClientRect().width;
        return tracks[Math.floor(region.scrollLeft / width)]?.dataset.calendarDate === wanted.date &&
          Math.abs(window.rebaseAnchor.getBoundingClientRect().left - wanted.left) <= 1 &&
          window.rebaseAnchor.isConnected;
      }, target);
      assert.equal(await days.count(), 42);
    }
    const limits = await student.evaluate(() => {
      const current = new Date();
      const shift = months => {
        const d = new Date(current.getFullYear(), current.getMonth() + months, 1);
        const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
        d.setDate(Math.min(current.getDate(), last));
        return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
      };
      return { earliest: shift(-3), latest: shift(12) };
    });
    for (const direction of [1, -1]) {
      const limit = direction > 0 ? limits.latest : limits.earliest;
      const edgeDay = direction > 0 ? days.last() : days.first();
      for (let attempt = 0; attempt < 42; attempt++) {
        const before = await edgeDay.getAttribute("data-calendar-date");
        await calendarRegion.evaluate((region, side) => {
          region.scrollLeft = side > 0 ? region.scrollWidth - region.clientWidth : 0;
        }, direction);
        if (before === limit) break;
        await student.waitForFunction(({ before, direction }) => {
          const tracks = document.querySelectorAll("[data-calendar-date]");
          return (direction > 0 ? tracks[tracks.length - 1] : tracks[0]).dataset.calendarDate !== before;
        }, { before, direction });
      }
      await student.waitForFunction(({ limit, direction }) => {
        const region = document.querySelector(".schedule-calendar-scroll");
        const tracks = region.querySelectorAll("[data-calendar-date]");
        const edge = direction > 0 ? tracks[tracks.length - 1] : tracks[0];
        return edge.dataset.calendarDate === limit &&
          Math.abs(region.scrollLeft - (direction > 0 ? region.scrollWidth - region.clientWidth : 0)) <= 1;
      }, { limit, direction });
      assert.equal(await edgeDay.getAttribute("data-calendar-date"), limit);
      const keys = await days.evaluateAll(items => items.map(el => el.dataset.calendarDate));
      assert.ok(keys.every(key => key >= limits.earliest && key <= limits.latest));
      assert.equal(keys.length, 42);
    }
    await student.getByRole("button", { name: "Вернуться к текущей дате" }).click();
    await student.getByRole("button", { name: /Свободное,.*13:00/ }).waitFor();
    const bookingTeacher = await calendar("teacher");
    await bookingTeacher.getByRole("button", { name: "Свободные слоты: подробности" }).click();
    await bookingTeacher.locator(".schedule-open-slot").click();
    await bookingTeacher.getByRole("searchbox", { name: "Поиск ученика по имени" }).fill("тест");
    await bookingTeacher.getByRole("button", { name: /^Тестовый ученик/ }).click();
    const bookingForm = bookingTeacher.getByRole("dialog", { name: "Свободный слот" });
    assert.equal(await bookingForm.locator(".schedule-slot-selection").textContent(), "Тестовый ученик");
    await bookingForm.getByRole("button", { name: "Записать ученика" }).click();
    await bookingForm.waitFor({ state: "hidden" });
    assert.equal(await bookingTeacher.getByRole("alertdialog").count(), 0);
    const adminEditor = await calendar("admin");
    await adminEditor.getByRole("button", { name: "Тестовый учитель", exact: true }).click();
    const adminBooked = adminEditor.locator(".schedule-free-time-block.is-booked");
    await adminBooked.waitFor();
    await adminBooked.scrollIntoViewIfNeeded();
    assert.ok(await adminBooked.evaluate(el => el.classList.contains("is-editable")));
    await adminBooked.click();
    const adminCancel = adminEditor.getByRole("alertdialog", { name: "Отменить запись и закрыть слот?" });
    await adminCancel.waitFor();
    await adminCancel.getByRole("button", { name: "Закрыть", exact: true }).click();
    const adminDrag = await adminBooked.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2,
        hour: el.parentElement.getBoundingClientRect().height / 24 };
    });
    await adminEditor.mouse.move(adminDrag.x, adminDrag.y);
    await adminEditor.mouse.down();
    await adminEditor.mouse.move(adminDrag.x, adminDrag.y + adminDrag.hour, { steps: 10 });
    await adminEditor.mouse.up();
    const adminMove = adminEditor.getByRole("alertdialog", { name: "Перенести урок?" });
    await adminMove.waitFor();
    assert.deepEqual(await adminMove.locator(".schedule-lesson-range").allTextContents(), ["13:00 – 13:50", "14:00 – 14:50"]);
    await adminMove.getByRole("button", { name: "Перенести", exact: true }).click();
    await adminEditor.getByRole("button", { name: /Вы записаны,.*14:00/ }).click();
    await adminCancel.getByRole("button", { name: "Отменить", exact: true }).click();
    await adminBooked.waitFor({ state: "hidden" });
    assert.deepEqual(actions, ["grant", "open", "book", "move", "cancel", "book", "move", "cancel_and_close"]);
    const adminTrack = adminEditor.locator(`[data-calendar-date="${localStart.slice(0, 10)}"]`);
    await adminEditor.setViewportSize({ width: 390, height: 900 });
    const holdSession = await adminEditor.context().newCDPSession(adminEditor);
    await holdSession.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    const holdPoint = await adminTrack.evaluate(track => {
      const region = track.closest(".schedule-calendar-scroll");
      region.scrollIntoView({ block: "start", inline: "nearest" });
      const rect = region.getBoundingClientRect();
      const bounds = track.getBoundingClientRect();
      region.scrollLeft += bounds.left - rect.left - 65;
      region.scrollTop += bounds.top + bounds.height / 2 - rect.top - 180;
      document.addEventListener("touchstart", event => {
        window.blankGridTouchPrevented = event.defaultPrevented;
      }, { once: true });
      const target = track.getBoundingClientRect();
      return { x: Math.round(target.left + target.width / 2), y: Math.round(target.top + target.height / 2) };
    });
    const selectStart = () => adminEditor.evaluate(() => document.body.dispatchEvent(new Event("selectstart", {
      bubbles: true, cancelable: true,
    })));
    assert.ok(await selectStart(), "Text remains selectable outside a calendar gesture");
    assert.equal(await adminEditor.locator(".schedule-calendar-range > span").evaluate(el =>
      getComputedStyle(el).webkitUserSelect), "none");
    await holdSession.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [holdPoint] });
    assert.ok(await adminEditor.evaluate(() => window.blankGridTouchPrevented),
      "Cancel the blank grid touch before native long-press recognition");
    assert.equal(await selectStart(), false);
    await adminEditor.locator(".schedule-cursor-time-indicator").waitFor();
    assert.equal(await adminEditor.evaluate(() => document.getSelection().toString()), "");
    await holdSession.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    assert.ok(await selectStart(), "Selection guard is released with the finger");
    await holdSession.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await holdSession.detach();
    const adminOpen = adminEditor.getByRole("button", { name: /Свободное,.*12:00/ });
    await adminOpen.waitFor();
    assert.equal(actions.filter(action => action === "open").length, 2, "One hold creates exactly one slot");
    await adminEditor.setViewportSize({ width: 1280, height: 900 });
    const grid = await adminTrack.boundingBox();
    await checkLessonColor(adminOpen, "open");
    await adminOpen.scrollIntoViewIfNeeded();
    const box = await adminOpen.boundingBox();
    await adminEditor.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await adminEditor.mouse.down();
    await adminEditor.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + grid.height / 24, { steps: 10 });
    await adminEditor.mouse.up();
    await adminEditor.getByRole("alertdialog", { name: "Перенести слот?" })
      .getByRole("button", { name: "Перенести", exact: true }).click();
    const movedOpen = adminEditor.getByRole("button", { name: /Свободное,.*13:00/ });
    await movedOpen.click();
    await adminEditor.getByRole("dialog", { name: "Свободный слот" }).getByRole("button", { name: "Закрыть слот" }).click();
    await movedOpen.waitFor({ state: "hidden" });
    assert.deepEqual(actions.slice(-3), ["open", "move", "close"]);
    for (const [minutesAgo, cssClass] of [[10, "is-booked"], [60, "is-past"]]) {
      const startsAt = new Date(Date.now() - minutesAgo * 60_000);
      slot = { ...slot, status: "booked", can_change: false, starts_at: startsAt.toISOString(),
        ends_at: new Date(startsAt.getTime() + 50 * 60_000).toISOString() };
      publish();
      const elapsedSlot = adminEditor.locator(".schedule-free-time-block." + cssClass);
      await elapsedSlot.waitFor();
      await checkLessonColor(elapsedSlot, minutesAgo === 10 ? "live" : "past");
      assert.equal(await elapsedSlot.locator("small").textContent() === "идёт урок", minutesAgo === 10);
      assert.equal(await elapsedSlot.evaluate(el => el.classList.contains("is-live")), minutesAgo === 10);
      assert.equal(await elapsedSlot.getAttribute("aria-disabled"), String(minutesAgo === 10));
      assert.equal(await elapsedSlot.evaluate(el => el.classList.contains("is-editable")), false);
      // Live lessons are locked. Administrators can still request a refund for past lessons.
      await elapsedSlot.click({ force: true });
      if (minutesAgo === 60) {
        await adminEditor.getByText("Отменить прошедший урок?", { exact: true }).waitFor();
        await adminEditor.getByText("На баланс ученика вернётся 1 урок", { exact: true }).waitFor();
        await adminEditor.getByText("Этот урок больше не будет считаться пройденным.").waitFor();
        await adminEditor.keyboard.press("Escape");
      }
      await adminEditor.getByRole("alertdialog").waitFor({ state: "hidden" });
    }

    // A saved outer scroll position must not be replayed when the user
    // explicitly opens a calendar that was collapsed during initial restoration.
    for (const width of [1280, 390]) {
      const mode = width > 1024 ? "content" : "document";
      const reopened = await calendar("admin", { width, height: 700 }, {
        "value:schedule.participants.participant": { id: "12", calendarVisible: false },
        "scroll:schedule": { [mode]: { top: 600, left: 0 } },
      });
      const expand = reopened.getByRole("button", { name: "Развернуть календарь" });
      await expand.waitFor();
      const position = () => reopened.evaluate(mode => mode === "content"
        ? document.querySelector(".workspace-content").scrollTop : window.scrollY, mode);
      await expand.scrollIntoViewIfNeeded();
      const before = await position();
      await expand.click();
      await reopened.waitForFunction(() => {
        const panel = document.querySelector(".schedule-calendar-frame > .ui-disclosure-panel");
        return panel && !panel.inert && panel.clientHeight === panel.querySelector(".schedule-calendar-scroll").offsetHeight;
      });
      assert.ok(Math.abs((await position()) - before) <= 2, `Unexpected automatic scroll after expansion at ${width}px`);
      await reopened.close();
    }

  } finally {
    releaseParticipantLoad();
    await browser.close();
    events.closeAllConnections();
    events.close();
    await new Promise((resolve, reject) => server.httpServer.close(error => error ? reject(error) : resolve()));
  }
});
