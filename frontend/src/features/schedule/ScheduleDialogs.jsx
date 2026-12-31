import { wallDate } from "../../shared/services/timezone.js";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { IconClock3, IconRotateCw, IconSearch, IconX } from "../../shared/components/Icons.jsx";
import Button from "../../shared/components/Button.jsx";
import IconButton from "../../shared/components/IconButton.jsx";
import Modal from "../../shared/components/Modal.jsx";
import CountBadge from "../../shared/components/CountBadge.jsx";
import FitText from "../../shared/components/FitText.jsx";
import ConfirmDialog from "../../shared/components/ConfirmDialog.jsx";
import { entryId, freeTimeDuration } from "./calendarDates.js";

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
    document.addEventListener("click", outside, true);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("click", outside, true);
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

const moveDate = new Intl.DateTimeFormat("ru-RU", {
  timeZone: "UTC", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
});

const quotaResetDate = new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", day: "numeric", month: "long" });

export function MovePills(props) {
  return <span class="schedule-move-pills">
    <span class="schedule-quota-remaining" data-level={!props.quota.limit ? "normal" : props.quota.remaining === 0 ? "empty" : props.quota.remaining / props.quota.limit <= 0.4 ? "low" : "normal"}>{props.quota.limit ? `Доступно переносов и отмен · ${props.quota.remaining} из ${props.quota.limit} (сброс: ${quotaResetDate.format(wallDate(new Date(props.quota.resets_at * 1000)))})` : "Переносы и отмены без лимита"}</span>
  </span>;
}

const normalizeStudentName = value => value.toLocaleLowerCase("ru").replace(/ё/g, "е");

function BookingStudentPicker(props) {
  const [query, setQuery] = createSignal("");
  const names = createMemo(() => props.students.map(student => ({
    student, name: normalizeStudentName(student.name),
  })));
  const matches = createMemo(() => {
    const words = normalizeStudentName(query()).trim().split(/\s+/);
    return names().filter(({ name }) => words.every(word => name.includes(word))).map(({ student }) => student);
  });
  let results;
  return (
    <div class="schedule-booking-picker">
      <label class="search workspace-search ui-toolbar-control">
        <IconSearch aria-hidden="true" />
        <input type="search" aria-label="Поиск ученика по имени" placeholder="Поиск по имени"
          aria-controls="free-slot-students" value={query()} onInput={event => {
            setQuery(event.currentTarget.value);
            if (props.selectedId) props.onSelect(undefined);
            if (results) results.scrollTop = 0;
          }} />
      </label>
      <div id="free-slot-students" class="schedule-participant-results"
        style={{ "--booking-rows": Math.min(4, props.students.length) }}
        role="group" aria-label="Ученики с доступными уроками"
        ref={element => { results = element; }}>
        <div class="schedule-participant-group" data-role="student">
          <For each={matches()} keyed={entryId}>{student => (
            <button type="button" class={["schedule-participant-option", { "is-selected": props.selectedId === student().id }]}
              aria-pressed={String(props.selectedId === student().id)}
              onClick={() => props.onSelect(student().id)}>
              <span class="schedule-participant-name"><FitText deferOffscreen text={student().name}>{student().name}</FitText></span>
              <CountBadge value={student().count} label="доступно уроков" title="Доступно уроков" />
            </button>
          )}</For>
          {matches().length === 0 && <p class="schedule-participant-empty" role="status">Ничего не найдено.</p>}
        </div>
      </div>
    </div>
  );
}

export default function ScheduleDialogs(options) {
  const quota = () => options.scheduleData()?.move_quota;
  const freeChange = () => (options.confirmation()?.block.free_change_until ?? 0) * 1000 > (options.now?.()?.getTime() ?? Date.now());
  const studentChoice = () => ["cancel", "select_move"].includes(options.confirmation()?.action) || Boolean(options.confirmation()?.target);
  const destinations = createMemo(() => {
    if (!studentChoice()) return [];
    const teacher = options.confirmation().block.teacher_id;
    return (options.scheduleData()?.slots ?? []).filter(slot => slot.teacher_id === teacher &&
      slot.status === "open" && slot.can_change && Date.parse(slot.starts_at) > Date.now());
  });
  const moveLabel = block => block.status === "booked" ? "Перенести урок" : "Перенести слот";
  return (
    <>
      <Show when={options.restriction()}>
        <Modal onClose={() => options.setRestriction(false)}>
          <div class="modal-head"><h2>Изменение записи недоступно</h2></div>
          <p>{options.restriction()}</p>
          <div class="modal-actions"><Button onClick={() => options.setRestriction(false)}>Понятно</Button></div>
        </Modal>
      </Show>
      <Show when={options.confirmation()?.action === "choose"}>
        <Modal class="schedule-slot-dialog" role="dialog" labelledBy="free-slot-title" onClose={() => options.setConfirmation(null)}>
          <div class="modal-head">
            <h2 id="free-slot-title">Свободный слот</h2>
            <IconButton aria-label="Закрыть" onClick={() => options.setConfirmation(null)}>
              <IconX />
            </IconButton>
          </div>
          <LessonTime start={options.confirmation().block.starts_at} end={options.confirmation().block.ends_at} />
          <Show when={options.confirmation().students.length} fallback={<p>Нет учеников с доступными уроками для записи.</p>}>
            <BookingStudentPicker students={options.confirmation().students}
              selectedId={options.confirmation().studentId}
              onSelect={studentId => options.setConfirmation(current => ({ ...current, studentId }))} />
          </Show>
          <div class="modal-actions">
            <Button variant="danger" onClick={() => options.setConfirmation({ block: options.confirmation().block, action: "close" })}>
              Закрыть слот
            </Button>
            <Button variant="primary" disabled={!options.confirmation().studentId}
              onClick={() => options.setConfirmation(current => ({ ...current, action: "book" }))}>
              Записать ученика
            </Button>
          </div>
        </Modal>
      </Show>
      <Show when={options.confirmation()?.action === "select_move"}>
        <Modal class="schedule-slot-dialog" role="dialog" labelledBy="move-choice-title" onClose={() => options.setConfirmation(null)}>
          <div class="modal-head"><h2 id="move-choice-title">Выберите время переноса</h2><IconButton aria-label="Закрыть" onClick={() => options.setConfirmation(null)}><IconX /></IconButton></div>
          <Show when={destinations().length} fallback={<p>В этом периоде нет свободного времени для переноса.</p>}>
            <For each={destinations()}>{slot => <Button onClick={() => options.setConfirmation(current => ({ ...current, target: slot, start: slot.starts_at, action: "move" }))}>{moveDate.format(wallDate(new Date(slot.starts_at)))}</Button>}</For>
          </Show>
          <div class="modal-actions"><Button variant="ghost" onClick={() => options.setConfirmation(current => ({ ...current, action: "cancel" }))}>Назад</Button></div>
        </Modal>
      </Show>
      <Show when={options.confirmation() && !["choose", "select_move"].includes(options.confirmation().action)}>
        <ConfirmDialog
          confirmDisabled={["move", "cancel", "cancel_and_close"].includes(options.confirmation().action) && options.confirmation().block.status === "booked" && quota()?.remaining === 0 && !freeChange()}
          titleId="schedule-confirmation-title"
          hideTitle={options.confirmation().action === "cancel"}
          describedBy="schedule-confirmation-description"
          title={{ move: moveLabel(options.confirmation().block) + "?", close: "Закрыть свободный слот?", book: options.confirmation().studentId ? "Записать ученика на урок?" : "Записаться на урок?", cancel: "Отменить запись", cancel_and_close: "Отменить запись и закрыть слот?", cancel_past: "Отменить прошедший урок?" }[options.confirmation().action]}
          confirmLabel={{ move: "Перенести", close: "Закрыть слот", book: options.confirmation().studentId ? "Записать" : "Записаться", cancel: "Отменить", cancel_and_close: "Отменить", cancel_past: "Отменить урок" }[options.confirmation().action]}
          cancelLabel="Перенести"
          cancelDisabled={options.confirmation().action === "cancel" && quota()?.remaining === 0 && !freeChange()}
          onCancel={options.confirmation().action === "cancel" ? () => options.setConfirmation(current => ({ ...current, action: "select_move" })) : undefined}
          tone={options.confirmation().action === "cancel" ? "ghost" : ["book", "move"].includes(options.confirmation().action) ? "primary" : "danger"}
          busy={options.busy()}
          onClose={() => options.setConfirmation(null)}
          onConfirm={async () => {
            const { block, action, start, target, studentId } = options.confirmation();
            if (await options.changeSlot(block, action, start, true, target, studentId)) options.setConfirmation(null);
          }}
        >
          <Show when={quota() && options.confirmation().block.status === "booked" &&
              (studentChoice() || options.confirmation().action === "move")}>
            <MovePills quota={quota()} />
            <Show when={freeChange()}><span>Перенос или отмена без расхода лимита в течение 5 минут после записи.</span></Show>
          </Show>
          <Show when={options.confirmation().action === "cancel_past"}>
            <strong class="schedule-refund-name">{options.confirmation().studentName}</strong>
          </Show>
          <Show when={options.confirmation().action === "book" && options.confirmation().studentName}>
            <strong>{options.confirmation().studentName}</strong>
          </Show>
          <Show when={options.confirmation().action === "book" && options.confirmation().block.teacher_name && !options.confirmation().students}>
            <strong>{options.confirmation().block.teacher_name}</strong>
          </Show>
          <Show when={options.confirmation().students}>
            <strong>{options.confirmation().students.find(student => student.id === options.confirmation().studentId)?.name}</strong>
          </Show>
          <LessonTime start={options.confirmation().block.starts_at} end={options.confirmation().block.ends_at}
            label={options.confirmation().action === "move" ? "Было · " : ""} />
          <Show when={options.confirmation().action === "cancel_past"}>
            <span class="schedule-refund-summary">
              <IconRotateCw size={18} aria-hidden="true" />
              <span>
                <strong>На баланс ученика вернётся 1 урок</strong>
                Этот урок больше не будет считаться пройденным.
              </span>
            </span>
          </Show>
          {options.confirmation().action === "move" && <LessonTime start={options.confirmation().start} label="Станет · " />}
          {options.formError() && <span role="alert">{options.formError()}</span>}
        </ConfirmDialog>
      </Show>
    </>
  );
}
