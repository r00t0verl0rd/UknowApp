import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { preview } from "vite";

const HOST = "http://127.0.0.1:22261";

test("chat header actions use neutral info icons and delivery details retain their status colors", { timeout:90000 }, async () => {
  const server = await preview({ preview:{host:"127.0.0.1",port:22261,strictPort:true},logLevel:"error" });
  const browser = await chromium.launch({ executablePath:process.env.CHROMIUM_PATH });
  try {
    for (const width of [375, 768, 1366]) {
      for (const theme of ["light", "dark-soft"]) {
        const page = await browser.newPage({ viewport:{width,height:850} });
        await page.goto(HOST);
        await page.evaluate(value => {
          document.documentElement.dataset.theme = value;
          document.body.innerHTML = `
            <div class="workspace-shell">
              <div class="chat-head-tools">
                <label class="chat-message-filter-control ui-chat-head-action" aria-label="Фильтр сообщений">
                  <svg viewBox="0 0 24 24"><path d="M4 7h16M7 12h10M10 17h4"/></svg>
                  <span class="chat-message-filter">
                    <select aria-label="Фильтр сообщений"><option>Все сообщения</option></select>
                  </span>
                </label>
                <button class="icon-btn ui-icon-button ui-icon-button--large ui-chat-head-action"
                  aria-label="Закрыть и удалить личный диалог">
                  <svg viewBox="0 0 24 24"><path d="M3 6h18M9 6V4h6v2M5 6l1 15h12l1-15"/></svg>
                </button>
              </div>
              <div class="message">
                <button class="icon-btn ui-icon-button message-detail-btn" data-delivery-complete="true"
                  aria-label="Доставка без проблем"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/></svg></button>
                <button class="icon-btn ui-icon-button message-detail-btn" data-delivery-complete="false"
                  aria-label="Есть предупреждение"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/></svg></button>
              </div>
              <section class="message-delivery-popover" popover="manual">
                <span class="delivery-state sender">Отправитель</span>
                <span class="delivery-state recipient">Получатель</span>
                <span class="delivery-state external failed">Не отправлено</span>
                <span class="delivery-state external delivered">Отправлено</span>
                <span class="delivery-state failed">Не доставлено</span>
                <span class="delivery-state">Сохранено</span>
                <span data-color="info" style="color:var(--info)">info</span>
                <span data-color="success" style="color:var(--success)">success</span>
                <span data-color="danger" style="color:var(--danger)">danger</span>
              </section>
            </div>
          `;
          document.querySelector(".message-delivery-popover").showPopover();
        }, theme);
        const actual = await page.evaluate(() => {
          const filter = document.querySelector(".chat-message-filter-control");
          const close = document.querySelector(".chat-head-tools .ui-icon-button");
          const size = el => {
            const r = el.getBoundingClientRect();
            const svg = el.querySelector("svg").getBoundingClientRect();
            return {width:r.width,height:r.height,iconWidth:svg.width,iconHeight:svg.height};
          };
          const color = selector => getComputedStyle(document.querySelector(selector)).color;
          return {
            sender:color(".delivery-state.sender"),
            recipient:color(".delivery-state.recipient"),
            notSent:color(".delivery-state.external.failed"),
            sent:color(".delivery-state.external.delivered"),
            internalFailed:color(".delivery-state.failed:not(.external)"),
            muted:color(".delivery-state:not(.sender):not(.recipient):not(.external):not(.failed)"),
            info:color('[data-color="info"]'),
            success:color('[data-color="success"]'),
            danger:color('[data-color="danger"]'),
            filter:size(filter),
            close:size(close),
            closeText:close.textContent.trim(),
            complete:getComputedStyle(document.querySelector('[data-delivery-complete="true"]')).color,
            warning:getComputedStyle(document.querySelector('[data-delivery-complete="false"]')).color,
          };
        });
        assert.ok(actual.filter.width >= 32 && actual.filter.height >= 32, `usable filter at ${width}px (${theme})`);
        assert.ok(actual.filter.iconWidth > 0 && actual.filter.iconHeight > 0, "visible filter icon");
        assert.ok(actual.close.width >= 32 && actual.close.height >= 32, `usable close action at ${width}px (${theme})`);
        assert.ok(actual.close.iconWidth > 0 && actual.close.iconHeight > 0, "visible close icon");
        assert.equal(actual.closeText,"", "close button consists of a trash icon only");
        assert.equal(actual.complete,actual.warning,
          `info icon stays neutral regardless of delivery at ${width}px (${theme})`);
        assert.notEqual(actual.complete,actual.info, "info button does not use the blue status color");
        assert.equal(actual.sender, actual.info);
        assert.equal(actual.recipient, actual.info);
        assert.equal(actual.notSent, actual.muted);
        assert.equal(actual.sent, actual.success);
        assert.equal(actual.internalFailed, actual.danger);
        assert.notEqual(actual.sender, actual.notSent);
        await page.close();
      }
    }
  } finally {
    await browser.close();
    await new Promise((resolve,reject) => server.httpServer.close(err=>err?reject(err):resolve()));
  }
});
