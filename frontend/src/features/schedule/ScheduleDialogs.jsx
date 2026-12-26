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
const lessonPlural = new Intl.PluralRules("ru");
const lessonForms = { one: "урок", few: "урока", many: "уроков" };
const signedNumber = value => `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value)}`;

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

export function ScheduleBalancePopover(options) {
  const [quantity, setQuantity] = createSignal(0);
  const minQuantity = () => -Math.min(1000, Math.max(0, options.grant.available));
  const adjust = delta => setQuantity(value => Math.max(minQuantity(), Math.min(1000, value + delta)));
  let panel;
  const close = (restoreFocus = true) => {
    if (options.busy()) return;
    options.onClose();
    if (restoreFocus) options.anchor()?.querySelector("button")?.focus({ preventScroll: true });
  };
  createEffect(() => [], () => {
    panel?.focus({ preventScroll: true });
    const outside = event => {
      if (!options.anchor()?.contains(event.target) && !panel?.contains(event.target)) close(false);
    };
    const escape = event => {
      if (event.key === "Escape" && !options.busy()) {
        event.preventDefault();
        close();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  });
  const minutes = () => quantity() * freeTimeDuration;
  const balanceTitle = () => quantity() > 0 ? "Начислить уроки" : quantity() < 0 ? "Списать уроки" : "Изменить баланс";
  return (
    <div id="schedule-balance-popover" class="schedule-balance-popover" role="dialog"
      aria-labelledby="schedule-balance-title schedule-balance-name" tabindex="-1" ref={element => { panel = element; }}>
      <header class="schedule-balance-heading">
        <h2 id="schedule-balance-title">{balanceTitle()}</h2>
        <p id="schedule-balance-name">{options.grant.name}</p>
      </header>
      <form onSubmit={async event => {
        event.preventDefault();
        const amount = quantity();
        if (options.busy() || amount === 0 || amount < minQuantity() || amount > 1000) return;
        const { studentId, id, purchased } = options.grant;
        const body = { id, quantity: amount, expected_purchased: purchased };
        if (await options.save(`/students/${studentId}/${amount < 0 ? "corrections" : "grants"}`, "POST", body, true)) close();
      }}>
        <div class="schedule-balance-stepper">
          <Button variant="danger" aria-label="Снять 50 минут" disabled={options.busy() || quantity() <= minQuantity()}
            onClick={() => adjust(-1)}>−</Button>
          <output class="schedule-balance-display" aria-label="Изменение времени и количества уроков" aria-live="polite">
            <span class="schedule-balance-counter schedule-balance-minutes">
              <strong>{signedNumber(minutes())}</strong>
              <span>мин</span>
            </span>
            <span class="schedule-balance-counter schedule-balance-lessons">
              <strong>{signedNumber(quantity())}</strong>
              <span>{lessonForms[lessonPlural.select(Math.abs(quantity()))]}</span>
            </span>
          </output>
          <Button variant="success" aria-label="Добавить 50 минут" disabled={options.busy() || quantity() >= 1000}
            onClick={() => adjust(1)}>+</Button>
        </div>
        {options.formError() && <p role="alert">{options.formError()}</p>}
        <div class="schedule-balance-actions">
          <Button variant="ghost" disabled={options.busy()} onClick={() => close()}>Отмена</Button>
          <Button type="submit" variant={quantity() < 0 ? "danger" : quantity() > 0 ? "success" : "outline"}
            disabled={options.busy() || quantity() === 0} aria-busy={String(options.busy())}>
            {options.busy() ? "Применяем…" : "Применить"}
          </Button>
        </div>
      </form>
    </div>
  );
}

export default function ScheduleDialogs(options) {
  const moveLabel = block => block.status === "booked" ? "Перенести занятие" : "Перенести слот";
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
