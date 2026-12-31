import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { preview } from "vite";

const PORT = 22378;
const baseline = process.env.FIT_BASELINE === "1";
const reportDir = process.env.FIT_REPORT_DIR;
const cpuRate = reportDir ? 4 : 1;
async function snapshot(page, name) {
  if (reportDir) await page.screenshot({path:resolve(reportDir, name + ".png")});
}
async function measure(page, cdp, action) {
  await page.evaluate(() => {
    window.fitFrames = [];
    let last = performance.now();
    const tick = now => {
      window.fitFrames.push(now - last);
      last = now;
      window.fitFrame = requestAnimationFrame(tick);
    };
    window.fitFrame = requestAnimationFrame(tick);
  });
  const before = await cdp.send("Performance.getMetrics");
  await action();
  const after = await cdp.send("Performance.getMetrics");
  const frames = await page.evaluate(() => {
    cancelAnimationFrame(window.fitFrame);
    return window.fitFrames.sort((a,b) => a-b);
  });
  const metrics = Object.fromEntries(after.metrics.filter(m => ["LayoutCount","LayoutDuration","RecalcStyleCount","RecalcStyleDuration","ScriptDuration","TaskDuration"].includes(m.name)).map(m => [m.name,m.value-before.metrics.find(n => n.name===m.name).value]));
  return {metrics, frames:{count:frames.length,p95:frames[Math.floor(frames.length*.95)],max:frames.at(-1),slow:frames.filter(ms=>ms>33.3).length}};
}
const longTeacher = { id:7, role:"teacher", full_name:"Александрова Екатерина Константиновна" };
const students = Array.from({length:80}, (_, i) => ({
  id:100+i, role:"student", full_name:"Владимирова Александра Вячеславовна " + i,
  additional_info:"Индивидуальные занятия по английскому языку",
}));
const conversations = students.map((student, i) => ({
  id:i+1, status:"active", student, teacher:longTeacher,
  unread_count:0, admin_unread_count:0, message_count:12,
  created_at:"2026-11-20T10:00:00Z",
}));

async function assertFits(page, selector) {
  const clipped = selector => {
    const labels = [...document.querySelectorAll(selector)].filter(el => el.clientWidth > 0);
    return !labels.length ? [{ missing:selector }] : labels.flatMap(el => {
      const content = el.querySelector(".fit-text-content");
      const range = document.createRange();
      range.selectNodeContents(content);
      const rect = range.getBoundingClientRect();
      const bounds = el.getBoundingClientRect();
      return rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1 &&
        getComputedStyle(el).textOverflow !== "ellipsis" &&
        getComputedStyle(content).textOverflow !== "ellipsis" ? [] : [{text:content.textContent, width:bounds.width, textWidth:rect.width, font:getComputedStyle(content).fontSize}];
    });
  };
  try {
    const deadline = Date.now() + 5000;
    while ((await page.evaluate(clipped,selector)).length) {
      assert.ok(Date.now() < deadline, "all labels fit: " + selector);
      await page.waitForTimeout(100);
    }
  } catch (error) {
    console.log("FitText overflow", JSON.stringify((await page.evaluate(clipped,selector)).slice(0,8)));
    await snapshot(page,"overflow");
    throw error;
  }
}

test("long mobile names fit, retain role colors, and share a bounded number of resize observers", { timeout:90000 }, async () => {
  const server = await preview({ ...(process.env.FIT_BUILD_DIR ? {configFile:false,build:{outDir:resolve(process.env.FIT_BUILD_DIR)}} : {}), preview:{host:"127.0.0.1",port:PORT,strictPort:true}, logLevel:"error" });
  let browser;
  try {
    browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
    if (reportDir) await mkdir(reportDir,{recursive:true});
    const page = await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,serviceWorkers:"block"});
    await page.addInitScript(() => {
      localStorage.setItem("uknowapp-auth","1");
      window.fitObservers = new Set();
      const Native = window.ResizeObserver;
      window.ResizeObserver = class extends Native {
        observe(target, options) {
          if (target.classList.contains("fit-text")) window.fitObservers.add(this);
          return super.observe(target, options);
        }
      };
    });
    await page.route("**/api/**", route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === "/api/panel/me") return route.fulfill({json:{
        id:1, role:"admin", full_name:"Администратор школы с длинным именем",
        permissions:["structure.view","users.manage","dialogs.observe","dialogs.own","school.manage","boards.view"],
      }});
      if (pathname === "/api/admin/users") return route.fulfill({json:[longTeacher,...students]});
      if (pathname === "/api/admin/overview") return route.fulfill({json:{teachers:[],counts:{teachers:1,students:80}}});
      if (pathname === "/api/panel/conversations") return route.fulfill({json:conversations});
      if (pathname.endsWith("/sync")) return route.fulfill({json:{messages:[],deleted_message_ids:[],updated_messages:[]}});
      if (pathname === "/api/view-preferences") return route.fulfill({json:{values:{}}});
      if (pathname === "/api/panel/events") return route.fulfill({status:204});
      return route.fulfill({json:[]});
    });
    await page.goto("http://127.0.0.1:" + PORT + "/dialogs");
    await page.waitForFunction(() => document.querySelectorAll(".chat-item").length === 80);
    if (!baseline) await assertFits(page, ".chat-item .fit-text");
    await page.evaluate(() => document.fonts.ready);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate",{rate:cpuRate});
    await cdp.send("Performance.enable");
    const resize = await measure(page,cdp,async () => {
      for (const width of [320,375,430,768,1280,768,430,375,320,390]) {
        await page.setViewportSize({width,height:844});
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      }
    });
    if (!baseline) await assertFits(page, ".chat-item .fit-text");
    const observers = await page.evaluate(() => window.fitObservers.size);
    await snapshot(page,"dialog-list");
    const list = await page.locator(".chat-items").boundingBox();
    const x = Math.round(list.x + list.width / 2);
    const startY = Math.round(list.y + list.height * .8);
    const endY = Math.round(list.y + list.height * .2);
    const scroll = await measure(page,cdp,async () => {
      for (let swipe=0;swipe<3;swipe++) {
        await cdp.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x,y:startY}]});
        for (let n=1;n<=10;n++) {
          await cdp.send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:[{x,y:Math.round(startY+(endY-startY)*n/10)}]});
          await page.waitForTimeout(16);
        }
        await cdp.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
        await page.waitForTimeout(350);
      }
    });
    const scrolled = await page.locator(".chat-items").evaluate(el=>el.scrollTop);
    console.log("FitText profile", JSON.stringify({cpuRate,observers,resize,scroll,scrolled}));
    if (reportDir) await writeFile(resolve(reportDir,"report.json"),JSON.stringify({cpuRate,observers,resize,scroll,scrolled},null,2));
    if (!baseline) {
      assert.ok(scrolled>0,"chat list scrolls using a touch gesture");
      assert.ok(scroll.metrics.LayoutCount < 30,
        "stable-width scrolling must not refit text every frame: " + JSON.stringify(scroll.metrics));
    }
    await page.locator(".chat-item").first().click();
    await page.locator(".participant-dialog-title").waitFor();
    if (!baseline) {
      await assertFits(page, ".participant-dialog-title .fit-text");
      await page.waitForFunction(() => {
        const box = document.querySelector(".participant-dialog-title .fit-text");
        const content = box.querySelector(".fit-text-content");
        const width = content.getBoundingClientRect().width;
        const outer = box.getBoundingClientRect(), inner = content.getBoundingClientRect();
        return (width >= box.clientWidth * .75 || !content.style.fontSize) &&
          Math.abs((outer.top + outer.bottom - inner.top - inner.bottom) / 2) <= 2;
      }, null, {timeout:5000});
    }
    const colors = await page.locator(".brand .fit-text-content").evaluate(el => ({
      primary:getComputedStyle(el).color, accent:getComputedStyle(el.lastElementChild).color,
    }));
    await snapshot(page,"dialog-heading");
    await page.getByRole("button",{name:"Структура",exact:true}).click();
    await page.locator(".admin-card").waitFor();
    const subtitle = await page.locator(".admin-card").getByText("Полное управление",{exact:true}).count();
    await snapshot(page,"structure");
    if (baseline) return;
    await assertFits(page,".admin-card .fit-text");
    assert.equal(subtitle,1,"administrator permissions subtitle remains visible");
    assert.notEqual(colors.primary,colors.accent,"brand retains both original colors");
    assert.ok(observers <= 2,"long lists use shared text observers");
  } finally {
    await browser?.close();
    await new Promise((resolve,reject) => server.httpServer.close(error=>error?reject(error):resolve()));
  }
});
