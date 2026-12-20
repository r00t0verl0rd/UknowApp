import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { preview } from "vite";

test("student opens schedule and books a displayed slot", async () => {
  const server = await preview({
    preview: { host: "127.0.0.1", port: 22482, strictPort: true },
    logLevel: "error",
  });
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
  });
  try {
    const page = await browser.newPage({
      viewport: { width: 390, height: 820 },
    });
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("dialog", (d) => d.accept());
    await page.addInitScript(() => localStorage.setItem("uknowapp-auth", "1"));
    let booked;
    const x = Math.floor(Date.now() / 1000) + 3600;
    await page.route("**/api/**", (route) => {
      const req = route.request(),
        u = new URL(req.url());
      let json = [];
      if (u.pathname === "/api/panel/me")
        json = {
          id: 3,
          role: "student",
          full_name: "Тест",
          permissions: ["dialogs.own"],
        };
      if (u.pathname === "/api/scheduling/people")
        json = {
          users: [
            { id: 2, name: "Ирина", role: "teacher" },
            { id: 3, name: "Тест", role: "student" },
          ],
          pairs: [[2, 3]],
          admins: [],
        };
      if (u.pathname === "/api/scheduling") {
        if (req.method() === "POST") booked = req.postDataJSON();
        json = {
          lessons: [],
          packs: [
            {
              id: 5,
              minutes: 50,
              available: 2,
              reserved: 0,
              used: 0,
              moves: 1,
            },
          ],
          settings: {},
          slots: u.searchParams.get("teacher") === "2" ? [x] : [],
        };
      }
      return route.fulfill({ json });
    });
    await page.goto("http://127.0.0.1:22482/boards");
    await page
      .getByRole("button", { name: "Расписание" })
      .click({ timeout: 10000 });
    await page.waitForURL("**/schedule");
    assert.equal(await page.locator("dialog.schedule").count(), 0);
    await page.getByRole("button", { name: "День", exact: true }).click();
    const date = new Date(x * 1000);
    const key = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    await page.getByLabel("Дата календаря").fill(key);
    await page
      .getByLabel("Преподаватель", { exact: true })
      .selectOption("2", { timeout: 5000 });
    await page.getByRole("button", { name: /^Записаться / }).click({ timeout: 5000 });
    await page.waitForTimeout(300);
    assert.deepEqual(errors, []);
    assert.equal(booked.action, "book");
    assert.equal(booked.student, 3);
    assert.equal(booked.teacher, 2);
    assert.equal(booked.start, x);
  } finally {
    await browser.close();
    await server.close();
  }
});

test("admin can select active colleagues in the personal chat dialog", async () => {
  const server = await preview({
    preview: { host: "127.0.0.1", port: 22483, strictPort: true },
    logLevel: "error",
  });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    const page = await browser.newPage();
    await page.addInitScript(() => localStorage.setItem("uknowapp-auth", "1"));
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      let json = [];
      if (path === "/api/panel/me") json = { id: 8, role: "admin", full_name: "Анна",
        permissions: ["dialogs.observe", "dialogs.own", "structure.view", "users.manage"] };
      if (path === "/api/admin/overview") json = { teachers: [] };
      if (path === "/api/scheduling/people") json = { admins: [
        { id: 8, name: "Анна", number: 1, active: true },
        { id: 12, name: "Ольга", number: 2, active: true },
        { id: 15, name: "Иван", number: 3, active: false },
      ] };
      return route.fulfill({ json });
    });
    await page.goto("http://127.0.0.1:22483/dialogs");
    await page.getByRole("button", { name: "Личные", exact: true }).click({timeout:8000});
    await page.getByRole("button", { name: "Новый диалог" }).click();
    const select = page.locator("select[name=participant]");
    await select.selectOption("12", { timeout:5000 });
    assert.deepEqual(await select.locator("option").allTextContents(), ["Выберите участника", "Ольга #A2"]);
  } finally {
    await browser.close();
    await server.close();
  }
});


test("admin opens standalone schedule between dialogs and users and drags a lesson", async () => {
  const server = await preview({
    preview: { host: "127.0.0.1", port: 22484, strictPort: true }, logLevel: "error",
  });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    await page.addInitScript(() => localStorage.setItem("uknowapp-auth", "1"));
    page.on("dialog", dialog => dialog.accept());
    const errors = [];
    page.on("pageerror", e => errors.push(String(e)));
    const date = new Date();
    date.setDate(date.getDate() + 1);
    date.setHours(10, 0, 0, 0);
    const start = date.getTime() / 1000;
    const day = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    let command;
    await page.route("**/api/**", route => {
      const req = route.request();
      const url = new URL(req.url());
      let json = [];
      if (url.pathname === "/api/panel/me") json = {
        id: 1, role: "admin", full_name: "Анна", permissions: ["dialogs.own", "users.manage", "structure.view"],
      };
      if (url.pathname === "/api/admin/overview") json = { teachers: [] };
      if (url.pathname === "/api/scheduling/people") json = {
        users: [{ id: 2, name: "Ирина", role: "teacher" }, { id: 3, name: "Иван", role: "student" }],
        pairs: [[2, 3]], admins: [],
      };
      if (url.pathname === "/api/scheduling") {
        if (req.method() === "POST") { command = req.postDataJSON(); json = { ok: true }; }
        else json = {
          lessons: [{ id: 7, teacher: 2, student: 3, start: command?.start ?? start,
            finish: (command?.start ?? start) + 3000, status: "scheduled", pack: 4 }],
          packs: [], slots: [], rules: [], history: [], settings: {},
        };
      }
      return route.fulfill({ json });
    });
    await page.goto("http://127.0.0.1:22484/dialogs");
    await page.getByRole("button", { name: "Расписание", exact: true }).click();
    await page.waitForURL("**/schedule");
    const nav = await page.locator("nav button").allTextContents();
    assert.equal(nav.indexOf("Расписание"), nav.indexOf("Диалоги") + 1);
    assert.equal(nav.indexOf("Пользователи"), nav.indexOf("Расписание") + 1);
    await page.getByRole("button", { name: "День", exact: true }).click();
    await page.getByLabel("Дата календаря").fill(day);
    const handle = page.getByRole("button", { name: "Перетащить урок" });
    await handle.waitFor();
    await handle.scrollIntoViewIfNeeded();
    const card = await handle.boundingBox();
    const column = await page.locator("[data-calendar-day]").boundingBox();
    const y = column.y + column.height * 3 / 13; // 11:00 in the 08:00–21:00 grid
    await page.mouse.move(card.x + card.width / 2, card.y + card.height / 2);
    await page.mouse.down();
    await page.mouse.move(column.x + column.width / 2, y, { steps: 12 });
    await page.mouse.up();
    await page.waitForFunction(() => !document.querySelector(".calendar-preview"));
    await page.waitForTimeout(300);
    assert.equal(command?.action, "move");
    assert.equal(command?.id, 7);
    assert.equal(command?.start, start + 3600);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
  }
});


test("admin manages student balance and schedule rules beside the selected person", async () => {
  const server = await preview({
    preview: { host: "127.0.0.1", port: 22485, strictPort: true }, logLevel: "error",
  });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    await page.addInitScript(() => localStorage.setItem("uknowapp-auth", "1"));
    const errors = [], commands = [];
    page.on("pageerror", error => errors.push(String(error)));
    await page.route("**/api/**", route => {
      const req = route.request(), url = new URL(req.url());
      let json = [];
      if (url.pathname === "/api/panel/me") json = {
        id: 1, role: "admin", full_name: "Анна",
        permissions: ["dialogs.own", "users.manage", "structure.view"],
      };
      if (url.pathname === "/api/admin/overview") json = { teachers: [] };
      if (url.pathname === "/api/scheduling/people") json = {
        users: [{ id: 2, name: "Ирина", role: "teacher" }, { id: 3, name: "Иван", role: "student" }],
        pairs: [[2, 3]], admins: [],
      };
      if (url.pathname === "/api/scheduling") {
        if (req.method() === "POST") { commands.push(req.postDataJSON()); json = { ok: true }; }
        else json = {
          lessons: [], slots: [], rules: [], history: [],
          packs: url.searchParams.get("student") === "3" ? [{
            id: 7, minutes: 50, available: 8, reserved: 1, used: 2, moves: 3,
          }] : [],
          settings: { moves: 3, deadline: 180, free: 360, notice: 20,
            cancel: true, push: true, telegram: false, max: false },
        };
      }
      return route.fulfill({ json });
    });
    await page.goto("http://127.0.0.1:22485/dialogs");
    await page.getByRole("button", { name: "Расписание", exact: true }).click();
    await page.waitForURL("**/schedule");
    await page.getByLabel("Ученик", { exact: true }).selectOption("3");
    await page.getByText("Абонемент №7").waitFor();
    assert.equal(await page.locator(".calendar-grid").count(), 0);
    const tabs = page.getByRole("navigation", { name: "Разделы расписания" });
    await tabs.getByText("Занятия", { exact: true }).click();
    await page.locator(".schedule-lesson-panel").waitFor();
    await tabs.getByText("Календарь").click();
    await page.locator(".calendar-grid").waitFor();
    assert.equal(await page.locator(".schedule-lesson-panel").count(), 0);
    await tabs.getByText("Баланс и абонементы").click();
    assert.equal(await page.getByRole("button", { name: "Баланс и абонементы" }).getAttribute("aria-pressed"), "true");
    await page.getByRole("button", { name: "Изменить остаток" }).click();
    await page.getByLabel(/Добавить или списать уроки/).fill("2");
    await page.getByLabel("Причина изменения").fill("Дополнительная оплата");
    await page.getByRole("button", { name: "Сохранить", exact: true }).click();
    await page.getByRole("button", { name: "Правила ученика" }).click();
    await page.getByLabel(/Перенос занятия/).selectOption("360");
    await page.getByRole("button", { name: "Сохранить правила" }).click();
    await page.waitForTimeout(100);
    assert.equal(commands.find(c => c.action === "adjust")?.count, 2);
    assert.equal(commands.find(c => c.action === "adjust")?.reason, "Дополнительная оплата");
    assert.equal(commands.find(c => c.action === "policy")?.settings.deadline, "360");
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
  }
});
