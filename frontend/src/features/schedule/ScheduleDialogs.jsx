import { wallDate } from "../../shared/services/timezone.js";
import { createEffect, createSignal, Show } from "solid-js";
import { IconClock3 } from "../../shared/components/Icons.jsx";
import Button from "../../shared/components/Button.jsx";
import Modal from "../../shared/components/Modal.jsx";
import ConfirmDialog from "../../shared/components/ConfirmDialog.jsx";
import { formatCalendarTime, freeTimeDuration, slotStart } from "./calendarDates.js";

const lessonDate = new Intl.DateTimeFormat("ru-RU", {
  timeZone: "UTC", weekday: "long", day: "numeric", month: "long", year: "numeric",
});
const lessonClock = new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", hour: "2-digit", minute: "2-digit" });

function LessonTime(props) {
  const start = Date.parse(props.start);
  const end = props.end ? Date.parse(props.end) : start + freeTimeDuration * 60_000;
  const minutes = Math.round((end - start) / 60_000);
  return (
    <span class="schedule-lesson-time">
      <span class="schedule-lesson-date">{props.label}{lessonDate.format(wallDate(new Date(start)))}</span>
      <span class="schedule-lesson-range">
        <time datetime={props.start}>{lessonClock.format(wallDate(new Date(start)))}</time>
        {" – "}
        <time datetime={new Date(end).toISOString()}>{lessonClock.format(wallDate(new Date(end)))}</time>
      </span>
      <span class="schedule-lesson-duration"><IconClock3 size={16} aria-hidden="true" />{minutes} мин</span>
    </span>
  );
}

export default function ScheduleDialogs(options) {
  const moveLabel = block => block.status === "booked" ? "Перенести занятие" : "Перенести слот";
  const [grantAmount, setGrantAmount] = createSignal("1");
  createEffect(() => options.grant()?.id, () => { setGrantAmount("1"); });
  const maxAmount = () => options.grant()?.correction ? Math.min(options.grant().available, 1000) : 1000;
  const validAmount = () => Number.isInteger(Number(grantAmount())) && Number(grantAmount()) >= 1 && Number(grantAmount()) <= maxAmount();
  const adjustAmount = delta => setGrantAmount(String(Math.max(1, Math.min(maxAmount(), (Number(grantAmount()) || 0) + delta))));
  return (
    <>
      <Show when={options.restriction()}>
        <Modal onClose={() => options.setRestriction(false)}>
          <div class="modal-head"><h2>Изменение записи недоступно</h2></div>
          <p>{options.restrictionMessage}</p>
          <div class="modal-actions"><Button onClick={() => options.setRestriction(false)}>Понятно</Button></div>
        </Modal>
      </Show>
      <Show when={options.slotForm()}>
        <Modal onClose={() => options.setSlotForm(null)} closeOnBackdrop={!options.busy()}>
          <div class="modal-head"><h2>Перенести занятие</h2></div>
          <LessonTime start={options.slotForm().block.starts_at} end={options.slotForm().block.ends_at} />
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
              const { block } = options.slotForm();
              const saved = await options.changeSlot(block, "move", start, true);
              if (saved) options.setSlotForm(null);
            } catch (error) {
              options.setFormError(error.message);
            }
          }}>
            <label>Дата и местное время <input type="datetime-local" name="start" step="300" required
              value={`${options.slotForm().block.dayKey}T${formatCalendarTime(options.slotForm().block.startMinute)}`} /></label>
            {options.formError() && <p role="alert">{options.formError()}</p>}
            <div class="modal-actions">
              <Button variant="ghost" type="button" disabled={options.busy()} onClick={() => options.setSlotForm(null)}>Отмена</Button>
              <Button type="submit" disabled={options.busy()}>Сохранить</Button>
            </div>
          </form>
        </Modal>
      </Show>
      <Show when={options.grant()}>
        <Modal class={`schedule-balance-modal ${options.grant().correction ? "is-correction" : "is-grant"}`} onClose={() => options.setGrant(null)} closeOnBackdrop={!options.busy()}>
          <div class="modal-head"><h2>{options.grant().correction ? "Снять занятия" : "Начислить занятия"} · {options.grant().name}</h2></div>
          <form onSubmit={async (event) => {
            event.preventDefault();
            const fields = new FormData(event.currentTarget);
            if (options.busy() || !validAmount()) return;
            const quantity = Number(fields.get("quantity"));
            const { studentId, id, purchased, correction } = options.grant();
            const body = { id, quantity: correction ? -quantity : quantity, expected_purchased: purchased };
            if (await options.save(`/students/${studentId}/${correction ? "corrections" : "grants"}`, "POST", body, true)) options.setGrant(null);
          }}>
            <div class="schedule-balance-field">
              <div class="schedule-balance-stepper">
                <Button variant="outline" aria-label="Уменьшить количество" disabled={options.busy() || Number(grantAmount()) <= 1} onClick={() => adjustAmount(-1)}>−</Button>
                <input id="schedule-balance-quantity" aria-label="Количество занятий" type="number" name="quantity" min="1" max={maxAmount()} step="1"
                  inputmode="numeric" required disabled={options.busy()} value={grantAmount()}
                  onInput={event => setGrantAmount(event.currentTarget.value)} />
                <Button variant="outline" aria-label="Увеличить количество" disabled={options.busy() || Number(grantAmount()) >= maxAmount()} onClick={() => adjustAmount(1)}>+</Button>
              </div>
            </div>
            {options.formError() && <p role="alert">{options.formError()}</p>}
            <div class="modal-actions">
              <Button variant="ghost" type="button" disabled={options.busy()} onClick={() => options.setGrant(null)}>Отмена</Button>
              <Button type="submit" class="schedule-balance-apply" disabled={options.busy() || !validAmount()} aria-busy={options.busy() ? "true" : "false"}>{options.busy() ? "Применяем…" : "Применить"}</Button>
            </div>
          </form>
        </Modal>
      </Show>
      <Show when={options.confirmation()}>
        <ConfirmDialog
          title={{ move: moveLabel(options.confirmation().block) + "?", close: "Закрыть свободный слот?", book: "Записаться на занятие?", cancel: "Отменить запись?", cancel_and_close: "Отменить запись и закрыть слот?" }[options.confirmation().action]}
          confirmLabel={{ move: "Перенести", close: "Закрыть слот", book: "Записаться", cancel: "Отменить", cancel_and_close: "Отменить" }[options.confirmation().action]}
          cancelLabel={options.confirmation().action === "close" ? "Отмена" : "Назад"}
          tone={["book", "move"].includes(options.confirmation().action) ? "primary" : "danger"}
          busy={options.busy()}
          preview={options.personal && ["cancel", "cancel_and_close"].includes(options.confirmation().action) &&
            <Button disabled={options.busy()} onClick={() => {
              const block = options.confirmation().block;
              options.setConfirmation(null);
              options.openSlotForm(block);
            }}>Перенести занятие</Button>}
          onClose={() => options.setConfirmation(null)}
          onConfirm={async () => {
            const { block, action, start, target } = options.confirmation();
            if (await options.changeSlot(block, action, start, true, target)) options.setConfirmation(null);
          }}
        >
          <LessonTime start={options.confirmation().block.starts_at} end={options.confirmation().block.ends_at}
            label={options.confirmation().action === "move" ? "Было · " : ""} />
          {options.confirmation().action === "move" && <LessonTime start={options.confirmation().start} label="Станет · " />}
          {options.confirmation().action === "book" && "Будет использовано 1 занятие."}
          {["cancel", "cancel_and_close"].includes(options.confirmation().action) && "На баланс ученику вернётся 1 занятие."}
          {options.formError() && <span role="alert">{options.formError()}</span>}
        </ConfirmDialog>
      </Show>
    </>
  );
}
