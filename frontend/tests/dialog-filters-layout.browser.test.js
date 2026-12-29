import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { preview } from "vite";
import { RESPONSIVE_VIEWPORT_WIDTHS } from "./support/responsive-viewports.js";

const HOST = "http://127.0.0.1:22252";

test("dialog search and select have readable sizing and adapt to the panel width", { timeout: 120000 }, async () => {
  const server = await preview({
    preview: { host: "127.0.0.1", port: 22252, strictPort: true }, logLevel: "error",
  });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    for (const role of ["admin", "teacher"]) {
      for (const width of RESPONSIVE_VIEWPORT_WIDTHS) {
        const page = await browser.newPage({ viewport: { width, height: 820 } });
        await page.route("**/api/**", route => {
          const path = new URL(route.request().url()).pathname;
          if (path === "/api/panel/me") return route.fulfill({ json: {
            role,
            id: role === "teacher" ? 9 : undefined,
            full_name: role === "teacher" ? "Преподаватель" : "Администратор",
            permissions: role === "admin"
              ? ["dialogs.observe", "dialogs.own", "users.manage", "structure.view"]
              : ["dialogs.own", "structure.view"],
          } });
          if (path === "/api/admin/overview") return route.fulfill({ json: { teachers: [] } });
          return route.fulfill({ json: [] });
        });
        await page.goto(HOST);
        await page.evaluate(() => localStorage.setItem("uknowapp-auth", "1"));
        await page.goto(HOST + "/dialogs");
        if (role === "admin") await page.getByRole("button", { name: "Личные", exact: true }).click();
        await page.getByRole("combobox", { name: "Фильтр диалогов" }).waitFor();
        for (const selection of ["all", "unread"]) {
          await page.getByRole("combobox", { name: "Фильтр диалогов" }).selectOption(selection);
          for (const rowWidth of [null, 250, 280, 320, 360]) {
            await page.evaluate(value => {
              const filters = document.querySelector(".chat-list-filters");
              // Тестируем узкие панели, не растягивая фильтры за пределы
              // фактической доступной ширины мобильного экрана.
              const available = filters.parentElement.clientWidth -
                parseFloat(getComputedStyle(filters.parentElement).paddingLeft) -
                parseFloat(getComputedStyle(filters.parentElement).paddingRight);
              filters.style.width = value ? Math.min(value, available) + "px" : "";
            }, rowWidth);
          const layout = await page.evaluate(() => {
            const filters = document.querySelector('.chat-list-filters');
            const search = document.querySelector(".chat-list-filters > .search");
            const filter = document.querySelector(".chat-list-filters > .chat-filter");
            const input = search.querySelector("input");
            const select = filter.querySelector("select");
            const a = search.getBoundingClientRect(), b = filter.getBoundingClientRect();
            const canvas = document.createElement("canvas"), ctx = canvas.getContext("2d");
            const inputStyle = getComputedStyle(input);
            ctx.font = inputStyle.font;
            const placeholderWidth = ctx.measureText(input.placeholder).width;
            const selectStyle = getComputedStyle(select);
            const wrapper = select.parentElement;
            const arrow = getComputedStyle(wrapper, "::after");
            const arrowRect = wrapper.getBoundingClientRect();
            const arrowMatrix = new DOMMatrixReadOnly(arrow.transform);
            const arrowHeight = parseFloat(arrow.height);
            const arrowWidth = parseFloat(arrow.width);
            const arrowInset = parseFloat(arrow.right);
            const textInset = parseFloat(selectStyle.paddingLeft);
            const textEndInset = parseFloat(selectStyle.paddingRight);
            const arrowTop = parseFloat(arrow.top) + arrowMatrix.m42;
            ctx.font = selectStyle.font;
            const options = [...select.options];
            const optionWidth = Math.max(...options.map(o => ctx.measureText(o.textContent).width));
            const usableSelect = select.clientWidth - parseFloat(selectStyle.paddingLeft)
              - parseFloat(selectStyle.paddingRight);
            const usableInput = input.clientWidth - parseFloat(inputStyle.paddingLeft)
              - parseFloat(inputStyle.paddingRight);
            return {
              a: { x:a.x, y:a.y, width:a.width, height:a.height, right:a.right },
              b: { x:b.x, y:b.y, width:b.width, height:b.height, right:b.right },
              placeholderWidth, optionWidth, usableInput, usableSelect,
              columns: getComputedStyle(filters).gridTemplateColumns.split(' ').length,
              inputFont: parseFloat(inputStyle.fontSize), selectFont: parseFloat(selectStyle.fontSize),
              panelLeft: filters.getBoundingClientRect().left,
              arrowInset, textInset, textEndInset, arrowWidth,
              arrowCenterOffset: arrowTop + arrowHeight / 2 - arrowRect.height / 2,
              panelRight: document.querySelector(".chat-list").getBoundingClientRect().right,
            };
          });
          if (layout.columns === 1) {
            assert.ok(layout.b.y >= layout.a.y + layout.a.height - 1);
            assert.ok(Math.abs(layout.a.x - layout.b.x) < 2);
            assert.ok(Math.abs(layout.a.width - layout.b.width) < 2);
          } else {
            assert.ok(Math.abs(layout.a.y - layout.b.y) < 2);
            assert.ok(layout.b.x >= layout.a.right - 1);
          }
          assert.ok(layout.a.x >= layout.panelLeft - 1);
          assert.ok(layout.inputFont >= 13 && layout.selectFont >= 13);
          assert.ok(layout.b.right <= layout.panelRight);
          assert.ok(Math.abs(layout.a.height - layout.b.height) < 2,
            `${role} ${width}px: filter and search heights differ: ${JSON.stringify(layout)}`);
          assert.ok(layout.textInset >= 8 && Math.abs(layout.textInset - layout.arrowInset) < 1,
            `${role} ${width}px: filter text and arrow need balanced insets: ${JSON.stringify(layout)}`);
          assert.ok(Math.abs(layout.arrowCenterOffset) < 1,
            `${role} ${width}px: filter arrow must be vertically centered: ${JSON.stringify(layout)}`);
          assert.ok(layout.textEndInset >= layout.arrowInset + layout.arrowWidth + 3,
            `${role} ${width}px: filter text needs clearance from arrow: ${JSON.stringify(layout)}`);
          assert.ok(layout.usableInput >= layout.placeholderWidth - 1,
            `${role} ${width}px: search placeholder is clipped: ${JSON.stringify(layout)}`);
          assert.ok(layout.usableSelect >= layout.optionWidth - 1,
            `${role} ${width}px: some filter options are clipped: ${JSON.stringify(layout)}`);
          }
        }
        await page.close();
      }
    }
  } finally {
    await browser.close();
    await new Promise((resolve, reject) =>
      server.httpServer.close(error => error ? reject(error) : resolve()));
  }
});
