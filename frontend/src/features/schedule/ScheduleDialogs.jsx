import { createEffect, createSignal, Show } from "solid-js";
import Button from "../../shared/components/Button.jsx";
import Modal from "../../shared/components/Modal.jsx";
import ConfirmDialog from "../../shared/components/ConfirmDialog.jsx";
import { formatCalendarTime, freeTimeDuration, slotStart } from "./calendarDates.js";

export default function ScheduleDialogs(options) {
  const [grantAmount, setGrantAmount] = createSignal("1");
  const [reason, setReason] = createSignal("");
  createEffect(() => options.grant()?.id, () => { setGrantAmount("1"); setReason(""); });
  const maxAmount = () => options.grant()?.correction ? Math.min(options.grant().available, 1000) : 1000;
  const validAmount = () => Number.isInteger(Number(grantAmount())) && Number(grantAmount()) >= 1 && Number(grantAmount()) <= maxAmount();
  const adjustAmount = delta => setGrantAmount(String(Math.max(1, Math.min(maxAmount(), (Number(grantAmount()) || 0) + delta))));
  return (
    <>
      <Show when={options.slotForm()}>
        <Modal onClose={() => options.setSlotForm(null)} closeOnBackdrop={!options.busy()}>
          <div class="modal-head"><h2>{options.slotForm().block ? "Перенести слот" : "Открыть слот"}</h2></div>
          <form onSubmit={async (event) => {
            event.preventDefault();
            const [day, localTime] = String(new FormData(event.currentTarget).get("start")).split("T");
            const [hours, minutes] = localTime.split(":").map(Number);
            if (hours * 60 + minutes + freeTimeDuration > 1440) {
              options.setFormError("Слот должен завершиться до конца выбранного дня.");
              return;
            }
            try {
              const start = slotStart(day, hours * 60 + minutes);
              const { id, block } = options.slotForm();
              const saved = block ? await options.changeSlot(block, "move", start, true)
                : await options.save("/slots", "POST", { id, starts_at: start }, true);
              if (saved) options.setSlotForm(null);
            } catch (error) {
              options.setFormError(error.message);
            }
          }}>
            <label>Дата и местное время <input type="datetime-local" name="start" step="300" required
              value={options.slotForm().block ? `${options.slotForm().block.dayKey}T${formatCalendarTime(options.slotForm().block.startMinute)}` : ""} /></label>
            {options.formError() && <p role="alert">{options.formError()}</p>}
            <div class="modal-actions">
              <Button variant="ghost" type="button" disabled={options.busy()} onClick={() => options.setSlotForm(null)}>Отмена</Button>
              <Button type="submit" disabled={options.busy()}>Сохранить</Button>
            </div>
          </form>
        </Modal>
      </Show>
      <Show when={options.grant()}>
        <Modal class="schedule-balance-modal" onClose={() => options.setGrant(null)} closeOnBackdrop={!options.busy()}>
          <div class="modal-head"><h2>{options.grant().correction ? "Снять занятия" : "Начислить занятия"}</h2></div>
          <form onSubmit={async (event) => {
            event.preventDefault();
            const fields = new FormData(event.currentTarget);
            if (options.busy() || !validAmount()) return;
            const quantity = Number(fields.get("quantity"));
            const { studentId, id, purchased, correction } = options.grant();
            const body = { id, quantity: correction ? -quantity : quantity, expected_purchased: purchased };
            if (correction) {
              body.reason = String(fields.get("reason")).trim();
              if (!body.reason) { options.setFormError("Укажите причину списания."); return; }
            }
            if (await options.save(`/students/${studentId}/${correction ? "corrections" : "grants"}`, "POST", body, true)) options.setGrant(null);
          }}>
            <div class="schedule-balance-person">
              <strong>{options.grant().name}</strong>
              <span>Уроков без записи: <b>{options.grant().available}</b></span>
            </div>
            <div class="schedule-balance-field">
              <label for="schedule-balance-quantity">Количество занятий</label>
              <div class="schedule-balance-stepper">
                <Button variant="outline" aria-label="Уменьшить количество" disabled={options.busy() || Number(grantAmount()) <= 1} onClick={() => adjustAmount(-1)}>−</Button>
                <input id="schedule-balance-quantity" type="number" name="quantity" min="1" max={maxAmount()} step="1"
                  inputmode="numeric" required disabled={options.busy()} value={grantAmount()}
                  onInput={event => setGrantAmount(event.currentTarget.value)} />
                <Button variant="outline" aria-label="Увеличить количество" disabled={options.busy() || Number(grantAmount()) >= maxAmount()} onClick={() => adjustAmount(1)}>+</Button>
              </div>
            </div>
            {options.grant().correction && <label class="schedule-balance-field">Причина списания
              <textarea name="reason" maxlength="500" required disabled={options.busy()} rows="3"
                placeholder="Укажите причину" value={reason()} onInput={event => setReason(event.currentTarget.value)} />
            </label>}
            <div class="schedule-balance-result" aria-live="polite">
              <span>Без записи после операции</span>
              <strong>{validAmount() ? options.grant().available + (options.grant().correction ? -Number(grantAmount()) : Number(grantAmount())) : "—"}</strong>
            </div>
            {options.formError() && <p role="alert">{options.formError()}</p>}
            <div class="modal-actions">
              <Button variant="ghost" type="button" disabled={options.busy()} onClick={() => options.setGrant(null)}>Отмена</Button>
              <Button type="submit" class={options.grant().correction ? "" : "schedule-balance-grant"} disabled={options.busy() || !validAmount() || (options.grant().correction && !reason().trim())}>{options.grant().correction ? "Снять занятия" : "Начислить занятия"}</Button>
            </div>
          </form>
        </Modal>
      </Show>
      <Show when={options.confirmation()}>
        <ConfirmDialog
          title={{ move: "Перенести слот?", close: "Закрыть свободный слот?", book: "Записаться на занятие?", cancel: "Отменить запись?", cancel_and_close: "Отменить запись и закрыть слот?" }[options.confirmation().action]}
          confirmLabel={{ move: "Перенести", close: "Закрыть слот", book: "Записаться", cancel: "Отменить запись", cancel_and_close: "Отменить и закрыть слот" }[options.confirmation().action]}
          cancelLabel="Назад"
          tone={["book", "move"].includes(options.confirmation().action) ? "primary" : "danger"}
          busy={options.busy()}
          preview={options.confirmation().action === "close" && <Button disabled={options.busy()} onClick={() => {
            const block = options.confirmation().block;
            options.setConfirmation(null);
            options.openSlotForm(block);
          }}>Перенести слот</Button>}
          onClose={() => options.setConfirmation(null)}
          onConfirm={async () => {
            const { block, action, start } = options.confirmation();
            if (await options.changeSlot(block, action, start, true)) options.setConfirmation(null);
          }}
        >
          {new Date(options.confirmation().block.starts_at).toLocaleString("ru-RU")}
          {options.confirmation().action === "move" && ` → ${new Date(options.confirmation().start).toLocaleString("ru-RU")}`}
          {options.confirmation().action === "book" && " · Будет использовано 1 занятие."}
          {["cancel", "cancel_and_close"].includes(options.confirmation().action) && " · На баланс вернётся 1 занятие."}
          {options.formError() && <span role="alert"> · {options.formError()}</span>}
        </ConfirmDialog>
      </Show>
    </>
  );
}
