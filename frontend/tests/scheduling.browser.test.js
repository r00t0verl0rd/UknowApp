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
    await page
      .getByLabel("Преподаватель", { exact: true })
      .selectOption("2", { timeout: 5000 });
    await page.locator(".slots button").click({ timeout: 5000 });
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
