import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { preview } from "vite";

// Compare identical synthetic accounts on two production builds on the same runner.
const [baseDir, headDir, output] = process.argv.slice(2);
assert.ok(baseDir && headDir && output, "Usage: node tests/visual-regression.mjs BASE_DIST HEAD_DIST REPORT");
await mkdir(output, { recursive: true });
const instant = new Date("2026-01-12T10:00:00Z");
const roles = ["admin", "teacher", "student"];
const viewports = [{ width: 390, height: 844 }, { width: 768, height: 900 }, { width: 1366, height: 900 }];
const people = [
  { id: 11, role: "teacher", full_name: "Тестовый преподаватель" },
  { id: 12, role: "student", full_name: "Тестовый ученик" },
];
const scenes = [];
for (const [i, role] of roles.entries()) {
  for (const [j, theme] of ["light", "dark-soft"].entries()) {
    scenes.push({ role, theme, viewport: viewports[(i + j) % 3], screen: "settings" });
    scenes.push({ role, theme, viewport: viewports[(i + j + 1) % 3], screen: j === 0 ? "schedule" : "dialogs" });
    scenes.push({ role, theme, viewport: viewports[(i + j + 2) % 3], screen: "popup" });
  }
}
for (const theme of ["light", "dark-soft"]) {
  scenes.push({ role:"admin", theme, viewport:viewports[0], screen:"structure" });
  scenes.push({ role:"admin", theme, viewport:viewports[0], screen:"dialog-heading" });
  scenes.push({ role:"admin", theme, viewport:viewports[0], screen:"schedule" });
}
function sceneName({ role, theme, viewport, screen }) {
  return [screen, role, theme, viewport.width].join("-");
}
const policy = { lesson_recipients: "both", student_change_notice_hours: 5, teacher_change_notice_hours: 5,
  student_move_limit: 5, teacher_move_limit: 5 };
const openSlot = {
  id: "visual-open-slot", teacher_id: 11, status: "open", revision: 1, can_change: true,
  starts_at: "2026-01-13T12:00:00Z", ends_at: "2026-01-13T12:50:00Z",
};
async function routeFixture(route, role, screen) {
  const path = new URL(route.request().url()).pathname;
  const admin = role === "admin";
  if (path === "/api/panel/me") return route.fulfill({ json: {
    id: admin ? 1 : role === "teacher" ? 11 : 12, role,
    full_name: admin ? "Администратор" : people.find(person => person.role === role).full_name,
    permissions: ["dialogs.own", "boards.view", ...(role !== "student" ? ["structure.view"] : []),
      ...(admin ? ["school.manage", "users.manage", "dialogs.observe"] : [])],
  } });
  if (path === "/api/view-preferences") return route.fulfill({ json: { values: {} } });
  if (path === "/api/panel/events") return route.fulfill({ contentType: "text/event-stream", body: ": connected\n\n" });
  if (path === "/api/push/public-key") return route.fulfill({ json: { enabled: false } });
  if (path === "/api/push/preferences") return route.fulfill({ json: {
    categories: { chat: { enabled: true },
      booking: { enabled: !admin, ...(admin ? { participant_ids: null } : {}) },
      change: { enabled: !admin, ...(admin ? { participant_ids: null } : {}) },
      ...(!admin ? { reminder: { enabled: true, minutes: 60 } } : {}),
      ...(role === "student" ? { balance: { enabled: true } } : {}),
    }, participants: admin ? people : [],
  } });
  if (path === "/api/admin/users") return route.fulfill({ json: people });
  if (path === "/api/panel/conversations" && screen === "dialog-heading") return route.fulfill({ json:[{
    id:25, status:"active", student:{...people[1],full_name:"Александрова Александра Вячеславовна"},
    teacher:{...people[0],full_name:"Владимирова Екатерина Константиновна"}, message_count:0,
    unread_count:0,admin_unread_count:0,created_at:"2026-01-12T10:00:00Z",
  }] });
  if (path.endsWith("/sync")) return route.fulfill({json:{messages:[],updated_messages:[],deleted_message_ids:[]}});
  if (path === "/api/admin/overview") return route.fulfill({ json: { teachers: [], counts: {} } });
  if (path === "/api/schedule/settings") return route.fulfill({ json: policy });
  if (path === "/api/schedule") return route.fulfill({ json: {
    ...policy, counters: { purchased: 5, active: 1, available: 4, past: 0 },
    assigned_teachers: [people[0]], queue: [],
    counter_details: screen === "popup" ? { queue: [{ id: 12, name: people[1].full_name, count: 4 }] } : {},
    slots: screen === "popup" ? [openSlot] : [{ id: "visual-lesson", teacher_id: 11, student_id: 12, student_name: people[1].full_name,
      status: "booked", revision: 1, can_change: true,
      starts_at: "2026-01-13T12:00:00Z", ends_at: "2026-01-13T12:50:00Z" }],
  } });
  return route.fulfill({ json: [] });
}

async function start(dir) {
  const server = await preview({ configFile: false, build: { outDir: resolve(dir) },
    preview: { host: "127.0.0.1", port: 0 }, logLevel: "error" });
  return { server, url: `http://127.0.0.1:${server.httpServer.address().port}` };
}
async function capture(browser, url, scene, baseline) {
  const page = await browser.newPage({ viewport: scene.viewport, timezoneId: "UTC", locale: "ru-RU",
    reducedMotion: "reduce", deviceScaleFactor: 1, serviceWorkers: "block",
    hasTouch: scene.viewport.width < 1024, isMobile: scene.viewport.width < 600 });
  try {
    await page.clock.setFixedTime(instant);
    await page.addInitScript(theme => {
      // Theme preview samples are intentionally randomized by the application.
      // Fix randomness only in this isolated screenshot context, not production.
      Math.random = () => 0.375;
      localStorage.setItem("uknowapp-auth", "1");
      localStorage.setItem("uknowapp-theme-v2", theme);
      localStorage.setItem("uknowapp-push-disabled", "1");
    }, scene.theme);
    await page.route("**/api/**", route => routeFixture(route, scene.role, scene.screen));
    const popup = scene.screen === "popup";
    const heading = scene.screen === "dialog-heading";
    const screen = popup ? (scene.role === "admin" ? "users" : "schedule") : heading ? "dialogs" : scene.screen;
    const query = popup && scene.role !== "admin" ? "?lessonAt=" + encodeURIComponent(openSlot.starts_at)
      : scene.role === "admin" && screen === "schedule" ? "?participant=12" : "";
    await page.goto(url + "/" + screen + query, { waitUntil: "domcontentloaded" });
    const target = popup ? "dialog.native-dialog[open]" :
      { settings: ".settings-page", schedule: ".schedule-calendar-panel", dialogs: ".chat-list", structure:".admin-card" }[screen];
    try {
      if (popup) {
        const trigger = scene.role === "admin"
          ? page.getByRole("button", { name: "Изменить профиль " + people[1].full_name })
          : page.getByRole("button", { name: /Свободное,.*12:00/ });
        await trigger.click({ timeout: 8000 });
      }
      await page.locator(target).waitFor({ timeout: 8000 });
      if (heading) {
        await page.locator(".chat-item").first().click({timeout:8000});
        await page.locator(".participant-dialog-title").waitFor({timeout:8000});
        if (!baseline) await page.waitForFunction(() => {
          const box = document.querySelector(".participant-dialog-title .fit-text");
          const content = box.querySelector(".fit-text-content");
          const range = document.createRange();
          range.selectNodeContents(content);
          const width = range.getBoundingClientRect().width;
          const outer = box.getBoundingClientRect(), inner = content.getBoundingClientRect();
          return width <= box.clientWidth + 1 && (width >= box.clientWidth * .75 || !content.style.fontSize || box.hasAttribute("data-fit-wrap")) &&
            parseFloat(getComputedStyle(content).fontSize) >= Math.min(10, parseFloat(getComputedStyle(box).fontSize)) - .1 &&
            Math.abs((outer.top + outer.bottom - inner.top - inner.bottom) / 2) <= 2;
        }, null, {timeout:5000});
      }
      if (scene.screen === "schedule" && scene.role === "admin") {
        await page.locator(".schedule-teacher-link").first().waitFor({timeout:8000});
        if (!baseline) await page.waitForFunction(() => [...document.querySelectorAll(".schedule-teacher-link .fit-text")].every(box => {
          const content = box.querySelector(".fit-text-content");
          const range = document.createRange();
          range.selectNodeContents(content);
          const rect = range.getBoundingClientRect(), bounds = box.getBoundingClientRect();
          return parseFloat(getComputedStyle(content).fontSize) >= Math.min(10,parseFloat(getComputedStyle(box).fontSize)) - .1 &&
            rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1;
        }), null, {timeout:5000});
      }
      if (scene.screen === "settings") {
        await page.locator(".settings-incoming").waitFor({ state: "attached", timeout: 8000 });
        if (scene.role === "admin") await page.waitForFunction(() => !document.querySelector('[name="student_change_notice_hours"]')?.disabled
          && Boolean(document.querySelector('[name="student_change_notice_hours"]')));
      }
    } catch (error) {
      // A newly added screen may not exist on the older base. Show that difference.
      if (!baseline) throw error;
      console.log("Base screen unavailable:", sceneName(scene));
    }
    await page.evaluate(async () => { await document.fonts.ready; });
    await page.mouse.move(0, 0);
    // Two consecutive identical screenshots guard against unfinished paint.
    const options = { animations: "disabled", caret: "hide", scale: "css" };
    let previous;
    for (let attempt = 0; attempt < 6; attempt++) {
      const current = await page.screenshot(options);
      if (previous?.equals(current)) return current;
      previous = current;
    }
    throw new Error("Unstable screenshot: " + sceneName(scene));
  } finally {
    await page.close();
  }
}

async function compare(page, before, after) {
  return page.evaluate(async ({ before, after }) => {
    const load = async encoded => {
      const image = new Image();
      image.src = "data:image/png;base64," + encoded;
      await image.decode();
      return image;
    };
    const [a, b] = await Promise.all([load(before), load(after)]);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(a.width, b.width);
    canvas.height = Math.max(a.height, b.height);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const pixels = image => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(image, 0, 0);
      return ctx.getImageData(0, 0, canvas.width, canvas.height);
    };
    const left = pixels(a), right = pixels(b);
    let changed = 0;
    for (let i = 0; i < left.data.length; i += 4) {
      const diff = Math.max(Math.abs(left.data[i] - right.data[i]), Math.abs(left.data[i + 1] - right.data[i + 1]),
        Math.abs(left.data[i + 2] - right.data[i + 2]), Math.abs(left.data[i + 3] - right.data[i + 3]));
      if (diff > 12) {
        changed++;
        right.data.set([235, 40, 100, 255], i);
      } else {
        for (let channel = 0; channel < 3; channel++) right.data[i + channel] = Math.round(right.data[i + channel] * .4 + 153);
      }
    }
    ctx.putImageData(right, 0, 0);
    return { changed, total: canvas.width * canvas.height, diff: canvas.toDataURL("image/png").split(",")[1] };
  }, { before: before.toString("base64"), after: after.toString("base64") });
}

const servers = [];
let browser;
try {
  servers.push(await start(baseDir));
  servers.push(await start(headDir));
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const canvas = await browser.newPage();
  const report = [];
  for (const scene of scenes) {
    const name = sceneName(scene);
    const before = await capture(browser, servers[0].url, scene, true);
    const after = await capture(browser, servers[1].url, scene, false);
    await writeFile(resolve(output, name + "-before.png"), before);
    await writeFile(resolve(output, name + "-after.png"), after);
    const result = await compare(canvas, before, after);
    // Minor rasterization noise is tolerated, but a small control change is visible.
    const changed = result.changed > 30;
    if (changed) await writeFile(resolve(output, name + "-diff.png"), Buffer.from(result.diff, "base64"));
    report.push({ scene: name, changed, changedPixels: result.changed, totalPixels: result.total });
    console.log(name, result.changed + " changed pixels", changed ? "REVIEW" : "OK");
  }
  await writeFile(resolve(output, "report.json"), JSON.stringify(report, null, 2));
  if (report.some(scene => scene.changed)) {
    const head = process.env.VISUAL_HEAD || "";
    const approved = /^[0-9a-f]{40}$/.test(head) && (process.env.VISUAL_PR_BODY || "").split(/\r?\n/)
      .some(line => line.trim() === "Visual approval: " + head);
    assert.ok(approved, "Visual changes require review of the artifact and explicit approval of the current PR head.");
  }
} finally {
  await browser?.close();
  for (const { server } of servers) await new Promise(resolve => server.httpServer.close(resolve));
}
