import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { preview } from "vite";

const HOST = "http://127.0.0.1:22236";

// Validate the real painted canvas and both native browser theme hints.
async function assertThemeCanvas(page, surfaces) {
  const result = await page.evaluate(surfaces => {
    const root = document.documentElement;
    const selectors = surfaces ?? ["html", "body", "#root", ".workspace-shell", ".workspace-shell > .sidebar",
      ".workspace-shell > .content", ".workspace-content"];
    const canvas = getComputedStyle(root).backgroundColor;
    const expected = root.dataset.theme === "light" ? "light" : "dark";
    const meta = document.querySelector('meta[name="theme-color"]').content;
    const sample = document.createElement("span");
    sample.style.backgroundColor = meta;
    document.body.append(sample);
    const chrome = getComputedStyle(sample).backgroundColor;
    sample.remove();
    return { canvas, chrome, expected,
      edgeCount:document.querySelectorAll(".browser-theme-edge, .browser-theme-edge-top, .browser-theme-edge-bottom").length,
      scheme: getComputedStyle(root).colorScheme,
      metaScheme: document.querySelector('meta[name="color-scheme"]').content,
      surfaces: selectors.map(selector => [selector, getComputedStyle(document.querySelector(selector)).backgroundColor]) };
  }, surfaces);
  assert.equal(result.chrome, result.canvas, JSON.stringify(result));
  assert.equal(result.scheme, result.expected, JSON.stringify(result));
  assert.equal(result.metaScheme, result.expected, JSON.stringify(result));
  for (const [selector, color] of result.surfaces) {
    const opaque = selector === "html" || selector.endsWith(".sidebar");
    assert.equal(color, opaque ? result.canvas : "rgba(0, 0, 0, 0)", selector + ": " + JSON.stringify(result));
  }
  assert.notEqual(result.canvas, "rgba(0, 0, 0, 0)");
  assert.equal(result.edgeCount, 0, "The document owns both edges in every display mode");
}
async function checkThemeSwitch(page) {
  const previous = await page.locator(".workspace-shell").getAttribute("data-workspace-page");
  const hadComposer = await page.locator(".chat-composer textarea").isVisible();
  await page.getByRole("button", { name: "Настройки", exact: true }).click();
  await page.waitForURL("**/settings");
  const settings = page.locator(".settings-page");
  await settings.waitFor();
  assert.equal(await page.getByRole("dialog", { name: "Настройки" }).count(), 0);
  const choices = settings.locator("#workspace-timezone-choices");
  await choices.waitFor({ state: "attached" });
  assert.equal(await choices.evaluate(el => el.closest(".ui-disclosure-panel").inert), true);
  assert.equal(await choices.evaluate(el => el.closest(".ui-disclosure-panel").getBoundingClientRect().height), 0);
  const toggle = settings.locator('.settings-theme-option[aria-pressed="false"]');
  for (let i = 0; i < 2; i++) {
    const before = await page.evaluate(() => ({
      theme:document.documentElement.dataset.theme,
      page:document.querySelector(".workspace-shell").dataset.workspacePage,
    }));
    await toggle.click();
    await assertThemeCanvas(page);
    await page.waitForFunction(() => !document.documentElement.hasAttribute("data-theme-switch"));
    const after = await page.evaluate(() => ({
      theme:document.documentElement.dataset.theme,
      page:document.querySelector(".workspace-shell").dataset.workspacePage,
    }));
    assert.equal(after.theme, before.theme === "light" ? "dark-soft" : "light");
    assert.equal(after.page, before.page, "Theme change must not navigate");
    await assertThemeCanvas(page);
    const size = page.viewportSize();
    if (size.width === 390) {
      for (const viewport of [{ width:size.height, height:size.width }, size]) {
        await page.setViewportSize(viewport);
        await page.evaluate(() => {
          // Simulate stale native hints on orientation/BFCache restoration.
          document.querySelector('meta[name="theme-color"]').content = "#ff0000";
          document.querySelector('meta[name="color-scheme"]').content = "light dark";
          window.dispatchEvent(new Event("orientationchange"));
          window.dispatchEvent(new Event("pageshow"));
        });
        await assertThemeCanvas(page);
        assert.notEqual(await page.locator(".workspace-shell").evaluate(el => getComputedStyle(el).position), "fixed");
      }
    }
  }
  const destinations = {
    chats: ["Диалоги", "dialogs", hadComposer ? ".chat-composer textarea" : ".chat-list"],
    boards: ["Доски", "boards", ".boards-placeholder"],
    users: ["Пользователи", "users", ".user-toolbar"],
  };
  const [label, path, selector] = destinations[previous];
  await page.getByRole("button", { name: label, exact: true }).click();
  await page.waitForURL("**/" + path);
  await page.locator(selector).waitFor();
}


test("keyboard-aware login, workspace dialogs and consistent touch buttons", { timeout: 50000 }, async () => {
  const server = await preview({ preview: { host: "127.0.0.1", port: 22236, strictPort: true }, logLevel: "error" });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true });
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/panel/me") return route.fulfill({ json: {
        id: 1, full_name: "Администратор", role: "admin",
        permissions: ["structure.view", "dialogs.own", "users.manage", "school.manage", "dialogs.observe"],
      } });
      if (path === "/api/admin/overview") return route.fulfill({ json: { teachers: [] } });
      if (path === "/api/panel/conversations" || path === "/api/panel/personal-conversations") {
        return route.fulfill({ json: [] });
      }
      return route.fulfill({ json: [] });
    });

    await page.goto(HOST);
    const login = page.getByRole("textbox", { name: "Логин" });
    await login.waitFor({ state: "visible" });
    for (const saved of ["light", "dark-soft"]) {
      await page.evaluate(value => localStorage.setItem("uknowapp-theme-v2", value), saved);
      await page.reload();
      await login.waitFor({ state: "visible" });
      assert.equal(await page.locator("html").getAttribute("data-theme"), saved);
      await assertThemeCanvas(page, ["html", "body", "#root"]);
    }
    await page.evaluate(() => {
      window.__fakeViewportHeight = window.visualViewport.height;
      Object.defineProperty(window.visualViewport, "height", {
        configurable: true, get() { return window.__fakeViewportHeight; },
      });
    });
    const logo = page.locator(".login-logo");
    const fullLogo = await logo.boundingBox();
    await login.focus();
    await page.evaluate(() => {
      window.__fakeViewportHeight = 345;
      window.visualViewport.dispatchEvent(new Event("resize"));
    });
    await page.waitForFunction(() => document.documentElement.hasAttribute("data-app-keyboard"));
    await page.waitForFunction(() => document.querySelector(".login-screen").clientHeight === 345);
    await page.waitForFunction(() => {
      const submit = document.querySelector(".login-submit").getBoundingClientRect();
      return submit.bottom <= window.visualViewport.height - 12;
    });
    await page.locator(".login-screen").evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
    const compactLogo = await logo.boundingBox();
    assert.ok(compactLogo.width >= 64, "The logo remains legible above the keyboard");
    assert.ok(compactLogo.width < fullLogo.width && compactLogo.width === compactLogo.height);
    const password = page.getByPlaceholder("Пароль");
    await password.focus();
    const beforeSwitch = await password.boundingBox();
    await page.evaluate(async () => {
      window.__fakeViewportHeight = 390;
      window.visualViewport.dispatchEvent(new Event("resize"));
      await new Promise(requestAnimationFrame);
      await Promise.all(document.querySelector(".login-screen").getAnimations().map(a => a.finished));
    });
    assert.deepEqual(await password.boundingBox(), beforeSwitch);
    await page.evaluate(() => {
      window.__fakeViewportHeight = 345;
      window.visualViewport.dispatchEvent(new Event("resize"));
    });
    await login.focus();
    assert.equal(await login.evaluate(el => el.closest(".login-screen").scrollTop), 0);
    const loginRect = await login.evaluate(el => {
      const { top, bottom } = el.getBoundingClientRect();
      return { top, bottom };
    });
    assert.ok(loginRect.top >= 0 && loginRect.bottom <= 345,
      "Login input remains reachable within the keyboard-visible viewport");

    await page.evaluate(() => {
      const dialog = document.createElement("dialog");
      dialog.className = "modal native-dialog";
      dialog.innerHTML = '<input aria-label="Модальное поле" />';
      document.body.append(dialog);
      dialog.showModal();
      dialog.querySelector("input").focus();
    });
    await page.waitForFunction(() => {
      const dialog = document.querySelector("dialog.native-dialog");
      return dialog && Math.round(dialog.getBoundingClientRect().top) >= 0 &&
        dialog.getBoundingClientRect().bottom <= 345;
    });
    await page.evaluate(() => {
      document.querySelector("dialog.native-dialog")?.remove();
      document.activeElement?.blur();
      window.__fakeViewportHeight = window.innerHeight;
      window.visualViewport.dispatchEvent(new Event("resize"));
    });
    await page.waitForFunction(() => !document.documentElement.hasAttribute("data-app-keyboard"));

    await page.evaluate(() => localStorage.setItem("uknowapp-auth", "1"));
    await page.goto(HOST);
    const signOut = page.getByRole("button", { name: "Выйти" });
    await signOut.waitFor({ state: "visible" });
    const iconBox = await signOut.evaluate(el => el.getBoundingClientRect().width);
    assert.ok(iconBox >= 36, "Mobile header icon buttons have adequate touch targets");
    const sidebar = page.locator(".workspace-shell > .sidebar");
    const sidebarBefore = await sidebar.boundingBox();
    await page.evaluate(() => {
      const dialog = document.createElement("dialog");
      dialog.className = "native-dialog modal";
      dialog.innerHTML = '<input /><div style="height:800px"></div><input />';
      document.body.append(dialog);
      dialog.showModal();
      dialog.firstElementChild.focus();
      Object.defineProperty(window.visualViewport, "height", { configurable: true, value: 340 });
      window.visualViewport.dispatchEvent(new Event("resize"));
    });
    await page.waitForFunction(() => document.documentElement.dataset.appKeyboard === "open");
    assert.deepEqual(await sidebar.boundingBox(), sidebarBefore, "A modal keeps the workspace header in place");
    await page.evaluate(() => document.querySelector("dialog[open]").lastElementChild.focus({ preventScroll: true }));
    await page.waitForFunction(() => {
      const dialog = document.querySelector("dialog[open]");
      return dialog.scrollTop > 0 && document.activeElement.getBoundingClientRect().bottom <= dialog.getBoundingClientRect().bottom;
    });
    await page.evaluate(() => {
      document.querySelector("dialog[open]").remove();
      delete window.visualViewport.height;
      window.visualViewport.dispatchEvent(new Event("resize"));
    });
    await signOut.click();
    const confirm = page.getByRole("alertdialog", { name: "Выйти из аккаунта?" });
    await confirm.waitFor({ state: "visible" });
    assert.equal(await confirm.locator(".eyebrow, .hint").count(), 0);
    const confirmationBounds = await confirm.boundingBox();
    const viewportHeight = await page.evaluate(() => innerHeight);
    assert.ok(Math.abs(confirmationBounds.y + confirmationBounds.height / 2 - viewportHeight / 2) < 3,
      "Short confirmation dialogs are centered");
    assert.ok(confirmationBounds.height < viewportHeight - 80, "Confirmation does not stretch to full screen");
    const dimensions = await confirm.getByRole("button", { name: "Нет" }).evaluate(el => {
      const b = el.getBoundingClientRect();
      return { width: b.width, height: b.height, fontSize: parseFloat(getComputedStyle(el).fontSize) };
    });
    assert.ok(dimensions.width >= 100 && dimensions.height >= 50 && dimensions.fontSize >= 15,
      `Confirmation button is usable: ${JSON.stringify(dimensions)}`);
    assert.ok((await confirm.getByRole("button", { name: "Да" }).boundingBox()).width >= 100);
    await confirm.getByRole("button", { name: "Нет" }).click();
    assert.equal(await confirm.count(), 0);
  } finally {
    await browser.close();
    await new Promise((resolve, reject) => server.httpServer.close(error => error ? reject(error) : resolve()));
  }
});

test("workspace header has clear spacing and mobile dialogs stay below it", { timeout: 90000 }, async () => {
  const server = await preview({ preview: { host: "127.0.0.1", port: 22236, strictPort: true }, logLevel: "error" });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    for (const role of ["teacher", "admin", "student"]) {
      for (const width of [320, 390, 768, 1280]) {
        const mobile = width <= 1024;
        const page = await browser.newPage({ viewport: { width, height: 780 }, isMobile: mobile, hasTouch: mobile });
        await page.addInitScript(() => localStorage.setItem("uknowapp-auth", "1"));
        await page.route("**/api/**", route => {
          const path = new URL(route.request().url()).pathname;
          if (path === "/api/panel/me") return route.fulfill({ json: {
            id: 7, role, full_name: "Пользователь",
            permissions: role === "admin"
              ? ["structure.view", "dialogs.own", "dialogs.observe", "users.manage", "school.manage", "boards.view"]
              : role === "teacher" ? ["structure.view", "dialogs.own", "boards.view"] : ["dialogs.own", "boards.view"],
          } });
          if (path === "/api/push/preferences") {
            const categories = role === "admin"
              ? { chat: { enabled: true }, booking: { enabled: false, participant_ids: null }, change: { enabled: false, participant_ids: null } }
              : role === "teacher"
                ? { chat: { enabled: true }, reminder: { enabled: false, minutes: 30 }, booking: { enabled: true }, change: { enabled: true } }
                : { chat: { enabled: true }, reminder: { enabled: true, minutes: 30 }, booking: { enabled: true }, change: { enabled: true }, balance: { enabled: true } };
            return route.fulfill({ json: { categories, participants: [] } });
          }
          if (path === "/api/admin/overview") return route.fulfill({ json: { teachers: [], counts: { teachers: 123, students: 4567 } } });
          if (path === "/api/panel/conversations" && role === "teacher") return route.fulfill({ json:
            Array.from({ length: 30 }, (_, i) => ({
              id: i + 1, type: "assignment", status: "active", unread_count: 0,
              student: { id: 100 + i, full_name: "Ученик " + (i + 1) },
              teacher: { id: 7, full_name: "Пользователь" },
            })),
          });
          return route.fulfill({ json: [] });
        });
        await page.goto(HOST + "/boards");
        await page.getByRole("button", { name: "Диалоги", exact: true }).waitFor();
        await page.locator(".boards-placeholder").waitFor();
        if (width === 390 || width === 1280) await checkThemeSwitch(page);
        if (role === "teacher" && mobile) {
          await page.getByRole("button", { name: "Структура", exact: true }).click();
          await page.locator(".teacher-constellation-student").first().waitFor();
          await page.evaluate(() => {
            // Смещение от старой прокрутки диалогов по странице.
            sessionStorage.setItem("uknowapp-view-v1:7", JSON.stringify({
              pages: { chats: { scroll: { document: { top: 45, left: 0 }, content: { top: 30, left: 0 } } } },
            }));
            window.scrollTo(0, 300);
          });
        }
        await page.getByRole("button", { name: "Диалоги", exact: true }).click();
        await page.locator(".chat-list").waitFor();
        if (width === 390 || width === 1280) await checkThemeSwitch(page);
        const geometry = await page.evaluate(async mobile => {
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const rect = el => el.getBoundingClientRect();
          const header = document.querySelector(".sidebar");
          const list = document.querySelector(".chat-list");
          const filters = list.querySelector(".chat-list-filters") || list.querySelector(".chat-items");
          const actions = [...document.querySelectorAll(mobile
            ? ".mobile-quick-actions > button" : ".topbar-actions > button")].map(rect);
          const nav = rect(header.querySelector("nav"));
          return {
            headerBottom: rect(header).bottom,
            filtersTop: rect(filters).top,
            listTop: rect(list).top,
            navTop: nav.top,
            actionBottom: Math.max(...actions.map(r => r.bottom)),
            actionGaps: actions.slice(1).map((r, i) => r.left - actions[i].right),
            actionCount: actions.length,
            documentScroll: window.scrollY,
            contentScroll: document.querySelector(".workspace-content").scrollTop,
          };
        }, mobile);
        assert.equal(geometry.actionCount, mobile ? 2 : 0);
        assert.ok(geometry.actionGaps.every(gap => gap >= 5),
          `${role} ${width}px: icon buttons have even gaps`);
        if (mobile) {
          assert.ok(geometry.navTop - geometry.actionBottom >= 6,
            `${role} ${width}px: navigation has a clear gap below quick actions`);
          assert.ok(geometry.listTop >= geometry.headerBottom && geometry.filtersTop >= geometry.headerBottom,
            `${role} ${width}px: dialogs and filters stay below the header: ${JSON.stringify(geometry)}`);
          assert.equal(geometry.documentScroll, 0);
          assert.equal(geometry.contentScroll, 0);
          if (role === "teacher") {
            await page.locator(".chat-item").first().waitFor();
            const afterScroll = await page.locator(".chat-items").evaluate(el => {
              el.scrollTop = 250;
              return { scroll: el.scrollTop, filterTop: document.querySelector(".chat-list-filters").getBoundingClientRect().top };
            });
            assert.ok(afterScroll.scroll > 0, "Long dialog lists can scroll independently");
            assert.ok(afterScroll.filterTop >= geometry.headerBottom, "Filters remain visible while dialogs scroll");
          }
        }
        if (mobile && role === "teacher") {
          const search = page.locator(".workspace-search input").first();
          assert.ok(await search.evaluate(el => parseFloat(getComputedStyle(el).fontSize) >= 16));
          await page.locator(".chat-item").first().click();
          const composer = page.locator(".chat-composer textarea");
          await composer.waitFor();
          if (width === 390) await checkThemeSwitch(page);
          await composer.focus();
          await page.waitForFunction(() => document.documentElement.dataset.workspaceKeyboard === "open");
          await page.evaluate(() => {
            Object.defineProperty(window.visualViewport, "height", { configurable: true, value: 350 });
            window.visualViewport.dispatchEvent(new Event("resize"));
          });
          await page.waitForFunction(() => {
            const box = document.querySelector(".chat-composer textarea").getBoundingClientRect();
            return box.top >= 0 && box.bottom <= 350;
          });
        }
        if (role === "admin") {
          await page.getByRole("button", { name: "Структура", exact: true }).click();
          const legend = page.locator(".structure-legend-row");
          await legend.waitFor();
          const checkGraph = () => legend.evaluate(el => {
            const counter = el.querySelector(".structure-legend");
            const a = counter.getBoundingClientRect();
            const b = el.querySelector(".structure-add-participant").getBoundingClientRect();
            const r = el.getBoundingClientRect();
            const items = [...counter.querySelectorAll(".structure-legend-item")];
            const [teachers, students] = items.map(item => item.getBoundingClientRect());
            const centerY = box => (box.top + box.bottom) / 2;
            return Math.abs(a.top - b.top) < 1 && a.right <= b.left + 1 &&
              a.left >= r.left - 1 && b.right <= r.right + 1 &&
              b.width >= 44 && el.scrollWidth <= el.clientWidth + 1 &&
              Math.abs(centerY(teachers) - centerY(students)) < 1 &&
              teachers.right <= students.left + 1 &&
              students.right <= a.right + 1 && counter.scrollWidth <= counter.clientWidth + 1 &&
              items.map(item => item.querySelector(".ui-count-badge").textContent.trim()).join(",") === "123,4567";
          });
          assert.ok(await checkGraph(), "both full counts and add button stay in one row at " + width + "px");
          if (width === 320) {
            for (const narrow of [430, 390, 375, 360, 350, 320, 280, 250, 220, 190]) {
              await legend.evaluate((el, n) => { el.style.width = n + "px"; }, narrow);
              assert.ok(await checkGraph(), "both full counts and add button stay in one row at " + narrow + "px panel width");
            }
            await legend.evaluate(el => { el.style.removeProperty("width"); });
          }
          const menuActionStyle = locator => locator.evaluate(el => {
            const style = getComputedStyle(el);
            return [style.backgroundColor, style.borderTopColor, style.borderRadius, style.color,
              style.fontSize, style.fontWeight, style.height, style.boxShadow];
          });
          await page.mouse.move(0, 0);
          const structureAction = page.locator(".structure-add-participant");
          assert.ok(await structureAction.evaluate(el => el.classList.contains("ui-action-button")));
          const referenceAction = await menuActionStyle(structureAction);
          for (const assignment of await page.locator(".add-student, .unassigned-student-actions > .ui-action-button").all()) {
            assert.deepEqual(await menuActionStyle(assignment), referenceAction, "assignment uses the shared action surface");
          }
          await page.getByRole("button", { name: "Пользователи", exact: true }).click();
          const toolbar = page.locator(".user-toolbar");
          await toolbar.waitFor();
          if (width === 390 || width === 1280) await checkThemeSwitch(page);
          await page.mouse.move(0, 0);
          const directoryAction = toolbar.locator(".user-add-btn");
          assert.ok(await directoryAction.evaluate(el => el.classList.contains("ui-action-button")));
          assert.deepEqual(await menuActionStyle(directoryAction), referenceAction, "directory uses the structure action surface");
          const check = () => toolbar.evaluate(el => {
            const a = el.querySelector(".user-add-btn").getBoundingClientRect();
            const b = el.querySelector(".user-total").getBoundingClientRect();
            const r = el.getBoundingClientRect();
            return Math.abs(a.top - b.top) < 1 && Math.abs(a.height - b.height) < 1 &&
              a.right <= b.left + 1 && a.left >= r.left - 1 && b.right <= r.right + 1 &&
              a.width >= 44 && el.scrollWidth <= el.clientWidth + 1;
          });
          assert.ok(await check(), "add participant and count share one row at " + width + "px");
          if (width === 320) {
            await toolbar.evaluate(el => { el.closest(".users-panel").style.width = "190px"; });
            assert.ok(await check(), "add participant remains beside the count in a very narrow panel");
          }
        }
        await page.close();
      }
    }
  } finally {
    await browser.close();
    await new Promise((resolve, reject) => server.httpServer.close(error => error ? reject(error) : resolve()));
  }
});

test("installed mobile header stays visible after portrait landscape portrait rotation", { timeout:30000 }, async () => {
  const server = await preview({ preview:{host:"127.0.0.1",port:22236,strictPort:true},logLevel:"error" });
  const browser = await chromium.launch({ executablePath:process.env.CHROMIUM_PATH });
  try {
    const page = await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    await page.addInitScript(()=>{
      Object.defineProperty(navigator,"standalone",{configurable:true,value:true});
      localStorage.setItem("uknowapp-auth","1");
    });
    await page.route("**/api/**",route=>{
      const path=new URL(route.request().url()).pathname;
      if(path==="/api/panel/me") return route.fulfill({json:{id:7,role:"admin",full_name:"Администратор",
        permissions:["structure.view","dialogs.own","users.manage","school.manage","dialogs.observe","boards.view"]}});
      if(path==="/api/admin/overview") return route.fulfill({json:{teachers:[],counts:{teachers:0,students:0}}});
      return route.fulfill({json:[]});
    });
    await page.goto(HOST+"/boards");
    await page.locator(".boards-placeholder").waitFor();
    await page.getByRole("button",{name:"Структура",exact:true}).click();
    await page.locator(".structure-legend-row").waitFor();
    await page.locator(".workspace-content").evaluate(el=>{
      const filler=document.createElement("div");
      filler.style.cssText="height:2200px;flex:none";
      el.append(filler);
      el.scrollTop=180;
    });
    for(const viewport of [{width:844,height:390},{width:390,height:844},{width:844,height:390},{width:390,height:844}]){
      await page.setViewportSize(viewport);
      await page.evaluate(()=>{
        window.dispatchEvent(new Event("orientationchange"));
        window.scrollTo(0,55);
        for(const el of [document.body,document.getElementById("root"),document.querySelector(".workspace-shell"),document.querySelector(".sidebar")]) el.scrollTop=55;
        window.dispatchEvent(new Event("uknow:viewportsettle"));
      });
      await page.waitForFunction(()=>{
        const shell=document.querySelector(".workspace-shell");
        const side=shell.querySelector(".sidebar");
        const brand=side.querySelector(".brand").getBoundingClientRect();
        const actions=side.querySelector(".mobile-quick-actions").getBoundingClientRect();
        return window.scrollY===0 && shell.scrollTop===0 && side.scrollTop===0 &&
          Math.abs(side.getBoundingClientRect().top)<2 && brand.top>=0 && actions.top>=0 &&
          brand.bottom<=side.getBoundingClientRect().bottom && actions.bottom<=side.getBoundingClientRect().bottom;
      });
      assert.equal(await page.locator(".sidebar").evaluate(el=>getComputedStyle(el).position),"relative");
      assert.equal(await page.locator(".workspace-shell").evaluate(el=>getComputedStyle(el).overflowY),"clip");
      assert.ok(await page.locator(".workspace-shell").evaluate(el=>{
        const style=getComputedStyle(el), r=el.getBoundingClientRect();
        return style.position==="fixed" && Math.abs(r.top)<1 && Math.abs(r.left)<1 &&
          Math.abs(r.width-innerWidth)<2 && Math.abs(r.height-innerHeight)<2 &&
          style.backgroundColor===getComputedStyle(document.documentElement).backgroundColor &&
          style.filter==="none" && style.backdropFilter==="none" &&
          !document.querySelector(".browser-theme-edge");
      }),"installed workspace has one matching full-viewport surface without artificial blur");
      assert.equal(await page.locator(".sidebar").evaluate(el=>getComputedStyle(el).boxShadow),"none");
      assert.ok(await page.locator(".workspace-content").evaluate(el=>el.scrollTop>100),"content scroll survives rotation");
      assert.ok(await page.locator(".mobile-quick-actions").getByRole("button", { name: "Настройки", exact: true }).evaluate(el=>{
        const r=el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
      }),"header buttons remain hit-testable");
    }
    // Emulate the inset that iOS exposes when the status bar overlays the app.
    await page.evaluate(() => document.documentElement.style.setProperty("--safe-top", "54px"));
    await page.getByRole("button", { name: "Настройки", exact: true }).click();
    await page.waitForURL("**/settings");
    for (const theme of ["light", "dark-soft", "light"]) {
      await page.getByRole("button", { name: theme === "light" ? "Светлая" : "Тёмная", exact: true }).click();
      await page.waitForFunction(value => document.documentElement.dataset.theme === value &&
        !document.documentElement.hasAttribute("data-theme-switch"), theme);
      await assertThemeCanvas(page, ["html", ".workspace-shell > .sidebar"]);
      assert.ok(await page.evaluate(() => {
        const bar = document.querySelector(".workspace-shell > .sidebar");
        return bar.contains(document.elementFromPoint(innerWidth / 2, 24)) &&
          bar.querySelector(".brand").getBoundingClientRect().top >= 54 &&
          bar.querySelector(".mobile-quick-actions").getBoundingClientRect().top >= 54;
      }), "the themed header covers the inset without obscuring controls");
    }
    await page.close();
  } finally {
    await browser.close();
    await new Promise((resolve,reject)=>server.httpServer.close(error=>error?reject(error):resolve()));
  }
});
