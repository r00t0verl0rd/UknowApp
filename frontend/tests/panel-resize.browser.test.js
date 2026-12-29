import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { preview } from "vite";

const PORT = 22354;
const HOST = "http://127.0.0.1:" + PORT;
const participant = { id: 9, role: "teacher", full_name: "Учитель" };
const chat = { id: 51, type: "personal", participant, title: participant.full_name,
  created_at: "2026-11-20T12:00:00Z", unread_count: 0 };

const panels = {
  sidebar: ".sidebar",
  "chat-list": ".chat-list",
  composer: ".chat-composer textarea",
};

async function assertComposerSeam(page) {
  const viewport = page.locator(".chat-detail > .messages");
  const history = await viewport.boundingBox();
  const edge = await viewport.evaluate(el => {
    const style = getComputedStyle(el);
    return {
      left:parseFloat(style.borderBottomLeftRadius),
      right:parseFloat(style.borderBottomRightRadius),
      padding:parseFloat(style.paddingBottom),
      mask:style.maskImage,
      supportsCards:CSS.supports("animation-timeline:view()") &&
        CSS.supports("animation-range:entry-crossing 0% entry-crossing 100%"),
    };
  });
  assert.ok(edge.right > 0 && edge.left === edge.right, "both lower history corners are rounded");
  if (edge.supportsCards) {
    const animation = await viewport.evaluate(el => {
      const probe = document.createElement("div");
      probe.className = "message";
      el.appendChild(probe);
      const name = getComputedStyle(probe).animationName;
      probe.remove();
      return name;
    });
    assert.equal(animation, "chat-card-edge");
  } else {
    assert.ok(edge.padding >= 8 && edge.mask.includes("linear-gradient"), "fade fits in the final message padding");
  }
  const form = await page.locator(".chat-detail > .chat-composer").boundingBox();
  assert.ok(Math.abs(history.y + history.height - form.y) <= 1,
    "message viewport ends at the composer resize line without a blank strip");
}

async function size(page, name) {
  const box = await page.locator(panels[name]).boundingBox();
  return name === "composer" ? box.height : box.width;
}

// Start from the *visible* boundary, including the few pixels on the panel side.
async function startDrag(page, name, delta) {
  const selector = '.panel-resizer[data-panel="' + name + '"]';
  const geometry = await page.evaluate(({ selector, name, panel }) => {
    const handle = document.querySelector(selector);
    const rect = handle.getBoundingClientRect();
    const border = document.querySelector(name === "composer" ? ".chat-composer" : panel).getBoundingClientRect();
    const x = name === "composer" ? border.left + border.width / 2 : border.right - 2;
    const y = name === "composer" ? border.top + 1 : rect.top + rect.height / 2;
    return { x, y, border: name === "composer" ? border.top : border.right,
      grabbed: document.elementFromPoint(x, y)?.closest(selector) === handle };
  }, { selector, name, panel: panels[name] });
  assert.equal(geometry.grabbed, true, name + " responds at the visible border");
  await page.evaluate(() => {
    window.testResizePointer = null;
    window.addEventListener("pointerdown", event => {
      window.testResizePointer = event.pointerId;
    }, { once: true, capture: true });
  });
  const before = await size(page, name);
  await page.mouse.move(geometry.x, geometry.y);
  await page.mouse.down();
  const guide = page.locator(".panel-resize-guide");
  await guide.waitFor();
  const initialGuide = await guide.boundingBox();
  const coordinate = name === "composer" ? initialGuide.y + 1 : initialGuide.x + 1;
  assert.ok(Math.abs(coordinate - geometry.border) <= 1, name + " guide aligns with border");
  const x = geometry.x + (name === "composer" ? 0 : delta);
  const y = geometry.y + (name === "composer" ? -delta : 50);
  await page.mouse.move(x, y, { steps: 4 });
  await page.waitForFunction(({ name, coordinate, delta }) => {
    const r = document.querySelector(".panel-resize-guide")?.getBoundingClientRect();
    return r && Math.abs((name === "composer" ? r.y + 1 : r.x + 1) -
      (coordinate + (name === "composer" ? -delta : delta))) <= 1;
  }, { name, coordinate, delta });
  assert.ok(Math.abs(await size(page, name) - before) <= 1, "layout stays unchanged during drag");
  return { before, x, y, selector, guide };
}

async function assertCommitted(page, name, drag, delta) {
  await drag.guide.waitFor({ state: "detached" });
  assert.ok(Math.abs(await size(page, name) - drag.before - delta) <= 1, name + " committed the dragged size");
  assert.equal(await page.locator(drag.selector).getAttribute("data-dragging"), null);
}

test("desktop splitters grab visible borders and keep their last position on release or lost capture", { timeout: 90000 }, async () => {
  const server = await preview({ preview: { host: "127.0.0.1", port: PORT, strictPort: true }, logLevel: "error" });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    for (const width of [1180, 1440]) {
      const page = await browser.newPage({ viewport: { width, height: 800 } });
      await page.addInitScript(() => localStorage.setItem("uknowapp-auth", "1"));
      await page.route("**/api/**", route => {
        const path = new URL(route.request().url()).pathname;
        if (path === "/api/panel/me") return route.fulfill({ json: {
          id: 1, role: "admin", full_name: "Администратор",
          permissions: ["dialogs.observe", "dialogs.own", "users.manage", "structure.view"],
        } });
        if (path === "/api/panel/events") return route.fulfill({ status: 204 });
        if (path === "/api/view-preferences") return route.fulfill({ json: { values: {} } });
        if (path === "/api/panel/personal-conversations") return route.fulfill({ json: [chat] });
        if (path === "/api/panel/personal-conversations/51/sync") return route.fulfill({ json: {
          messages: [], deleted_message_ids: [], updated_messages: [], summary: chat,
        } });
        if (path === "/api/admin/overview") return route.fulfill({ json: { teachers: [] } });
        return route.fulfill({ json: [] });
      });
      await page.goto(HOST + "/dialogs");
      await page.getByRole("button", { name: "Личные", exact: true }).click();
      await page.locator(".chat-item").first().click();
      await page.locator(".chat-composer textarea").waitFor();

      await assertComposerSeam(page);
      // Normal release well away from the separator's hit box.
      let drag = await startDrag(page, "sidebar", 30);
      await page.mouse.up();
      await assertCommitted(page, "sidebar", drag, 30);

      // Simulate the missing pointerup on return to the window with no buttons.
      drag = await startDrag(page, "chat-list", 30);
      await page.evaluate(() => window.dispatchEvent(new PointerEvent("pointermove", {
        pointerId: window.testResizePointer, pointerType: "mouse", buttons: 0,
        clientX: 0, clientY: 0, bubbles: true,
      })));
      await page.mouse.up();
      await assertCommitted(page, "chat-list", drag, 30);

      // Lost capture must commit the last valid size, not zero or the new cursor location.
      drag = await startDrag(page, "composer", 40);
      await page.evaluate(selector => document.querySelector(selector).dispatchEvent(
        new PointerEvent("lostpointercapture", { pointerId: window.testResizePointer, pointerType: "mouse" }),
      ), drag.selector);
      await page.mouse.up();
      await assertCommitted(page, "composer", drag, 40);
      await assertComposerSeam(page);
      const form = await page.locator(".chat-composer").boundingBox();
      const handle = await page.locator(drag.selector).boundingBox();
      assert.ok(form.y >= handle.y && form.y <= handle.y + handle.height, "resizer remains on composer border");

      // Escape deliberately cancels, unlike a lost pointer or focus.
      drag = await startDrag(page, "composer", 20);
      await page.keyboard.press("Escape");
      await page.mouse.up();
      await assertCommitted(page, "composer", drag, 0);

      drag = await startDrag(page, "composer", 20);
      await page.evaluate(() => window.dispatchEvent(new Event("blur")));
      await page.mouse.up();
      await assertCommitted(page, "composer", drag, 20);

      await page.setViewportSize({ width: 900, height: 800 });
      for (const name of Object.keys(panels)) {
        assert.equal(await page.locator('.panel-resizer[data-panel="' + name + '"]').isVisible(), false);
      }
      await page.close();
    }
  } finally {
    await browser.close();
    await new Promise((resolve, reject) => server.httpServer.close(err => err ? reject(err) : resolve()));
  }
});
